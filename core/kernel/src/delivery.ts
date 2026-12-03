import { EVENT_BUS_DEAD_LETTERED, KERNEL_EVENT_SOURCE, StoreError } from '@neusym/sdk';
import type {
  BusDeadLetteredPayload,
  BusDeliveryFailure,
  BusDeliveryReport,
  BusSlot,
  CommitRequest,
  CommitResult,
  IdGenerator,
  StoreSlot,
} from '@neusym/sdk';

/** Longest event chain a commit may extend when `maxEventDepth` is not set. */
export const DEFAULT_MAX_EVENT_DEPTH = 8;

/**
 * How committed events reach listeners:
 * - `manual`: only when the host calls `drainEvents` or `replayEvents` (deterministic; tests).
 * - `auto`: every commit with events schedules a delivery for its tenant. Hosts call
 *   `settleEvents()` before reading what listeners build (summaries, ledgers).
 */
export type EventDeliveryMode = 'manual' | 'auto';

/** An automatic delivery that reported failed handlers or the round limit, or threw. */
export interface DeliveryIssue {
  readonly tenantId: string;
  readonly report?: BusDeliveryReport;
  readonly error?: unknown;
  /**
   * The delay (ms) of the retry this delivery scheduled for the tenant, when it scheduled one. Absent
   * when nothing was left behind, or a retry was already pending.
   */
  readonly retryInMs?: number;
}

/**
 * With automatic delivery: how a tenant whose delivery left a consumer held on a failed event
 * (`onFailure: "block"`, or `"dead-letter"` with attempts left), threw, or hit the round limit is
 * delivered again without waiting for its next commit. The first retry comes `baseMs` after the
 * failure and each further one twice as late, up to `maxMs`; a delivery that leaves nothing held resets it.
 */
export interface DeliveryRetryOptions {
  /** Delay before the first retry (default `DEFAULT_DELIVERY_RETRY.baseMs`). */
  readonly baseMs?: number;
  /** Longest delay between retries (default `DEFAULT_DELIVERY_RETRY.maxMs`). */
  readonly maxMs?: number;
}

export const DEFAULT_DELIVERY_RETRY: Readonly<Required<DeliveryRetryOptions>> = Object.freeze({ baseMs: 250, maxMs: 30_000 });

/** Whether an automatic delivery left work it will not finish without another delivery. */
function leftWorkBehind(report: BusDeliveryReport | undefined, threw: boolean): boolean {
  if (threw) return true;
  if (!report) return false;
  // A failure that was not dead-lettered holds its consumer on that event until it is retried. A
  // delivery that yielded to another bus on the same store is retried too (review #30): if that bus
  // stops, nothing else would deliver the tenant's events.
  return (
    report.roundLimitReached === true ||
    report.yielded === true ||
    (report.failures ?? []).some((f) => !f.deadLettered)
  );
}

function resolveDeliveryRetry(retry: DeliveryRetryOptions | undefined): Required<DeliveryRetryOptions> {
  const baseMs = retry?.baseMs ?? DEFAULT_DELIVERY_RETRY.baseMs;
  const maxMs = retry?.maxMs ?? Math.max(baseMs, DEFAULT_DELIVERY_RETRY.maxMs);
  if (!Number.isFinite(baseMs) || baseMs < 0) throw new Error(`Kernel deliveryRetry.baseMs must be a non-negative number, got ${baseMs}.`);
  if (!Number.isFinite(maxMs) || maxMs < baseMs) {
    throw new Error(`Kernel deliveryRetry.maxMs must be a number no smaller than baseMs (${baseMs}), got ${maxMs}.`);
  }
  return { baseMs, maxMs };
}

/** What delivery reads of the kernel's boot options (on every use, as the kernel did). */
interface DeliveryOptions {
  readonly eventDelivery?: EventDeliveryMode;
  readonly onDeliveryIssue?: (issue: DeliveryIssue) => void;
  readonly deliveryRetry?: DeliveryRetryOptions;
  readonly ids: IdGenerator;
}

/**
 * How committed events reach listeners: the store view every commit goes through, automatic delivery
 * and its retries, dead-letter notices and redelivery, the bus's multi-process watch, and the hosts
 * watching the log. One per kernel; the kernel's public event methods call into it.
 */
export class EventDelivery {
  /**
   * Every commit the kernel or a kit makes goes through this view of the store: it refuses events
   * past the depth limit, and (with automatic delivery) wakes the bus for the committing tenant.
   */
  readonly store: StoreSlot;
  /** Tenants with an automatic delivery scheduled that has not started yet. */
  private readonly scheduledDeliveries = new Set<string>();
  /** Automatic deliveries scheduled or running. */
  private readonly activeDeliveries = new Set<Promise<void>>();
  private readonly deliveryRetry: Required<DeliveryRetryOptions>;
  /** Per tenant: the timer of its next delivery retry, and how many retries in a row left work behind. */
  private readonly retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly retryStreaks = new Map<string, number>();
  /** Set once the bus has registered its subscriptions; automatic delivery starts then. */
  private deliveryStarted = false;
  /** Stop handle for the bus's background multi-process watcher (`bus.watch`), when active. */
  private stopBusWatch?: () => Promise<void>;
  /** Hosts told when a tenant's event log may have grown (`watchEvents`). */
  private readonly eventWatchers = new Set<(tenantId: string) => void>();

  constructor(
    private readonly options: DeliveryOptions,
    rawStore: StoreSlot,
    private readonly bus: BusSlot,
    private readonly maxEventDepth: number,
    /** Whether the kernel is stopping: nothing is scheduled then. */
    private readonly isStopping: () => boolean
  ) {
    this.deliveryRetry = resolveDeliveryRetry(options.deliveryRetry);
    this.store = this.watchCommits(rawStore);
  }

  /** Lets commits wake the bus (once it has registered its subscriptions), or stops them waking it. */
  setStarted(started: boolean): void {
    this.deliveryStarted = started;
  }

  /** A view of `raw` whose `commit` enforces the event depth limit and schedules automatic delivery. */
  private watchCommits(raw: StoreSlot): StoreSlot {
    const commit = async (request: CommitRequest): Promise<CommitResult> => {
      for (const ev of request.events ?? []) {
        if ((ev.depth ?? 0) > this.maxEventDepth) {
          throw new StoreError(
            'EVENT_DEPTH_EXCEEDED',
            `Event "${ev.type}" from "${ev.source}" would be ${ev.depth} hops from the work that started its chain; the limit is ${this.maxEventDepth}. Events that keep causing each other are refused here.`,
            { eventType: ev.type, source: ev.source, depth: ev.depth, maxEventDepth: this.maxEventDepth, causationId: ev.causationId }
          );
        }
      }
      const result = await raw.commit(request);
      if (result.events.length > 0) {
        this.scheduleDelivery(request.tenantId);
        this.tellEventWatchers(request.tenantId);
      }
      return result;
    };
    return new Proxy(raw, {
      get(target, prop) {
        if (prop === 'commit') return commit;
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
  }

  /** `Kernel.watchEvents`. */
  watchEvents(listener: (tenantId: string) => void): () => void {
    this.eventWatchers.add(listener);
    return () => {
      this.eventWatchers.delete(listener);
    };
  }

  private tellEventWatchers(tenantId: string): void {
    for (const listener of [...this.eventWatchers]) {
      try {
        listener(tenantId);
      } catch {
        // A failing listener never fails the commit that told it.
      }
    }
  }

  /** With automatic delivery: one delivery per tenant waiting to start, however many commits asked. */
  private scheduleDelivery(tenantId: string): void {
    if (this.options.eventDelivery !== 'auto' || !this.deliveryStarted || this.isStopping()) return;
    if (this.scheduledDeliveries.has(tenantId)) return;
    this.scheduledDeliveries.add(tenantId);
    const delivery = Promise.resolve().then(async () => {
      this.scheduledDeliveries.delete(tenantId);
      let issue: DeliveryIssue | undefined;
      let report: BusDeliveryReport | undefined;
      let threw = false;
      try {
        report = await this.bus.drain(tenantId);
        await this.publishDeadLetterEvents(report);
        if (report.failed > 0 || report.roundLimitReached) issue = { tenantId, report };
      } catch (error) {
        threw = true;
        issue = { tenantId, error };
      }
      // A consumer held on a failed event is retried on a timer: no later commit may ever come to
      // wake the bus for this tenant, and a `dead-letter` consumer only reaches its last attempt
      // (and lets the events behind it through) by being retried.
      const retryInMs = leftWorkBehind(report, threw) ? this.scheduleRetry(tenantId) : this.clearRetry(tenantId);
      if (issue) {
        this.reportDeliveryIssue(retryInMs !== undefined ? { ...issue, retryInMs } : issue);
      }
    });
    this.activeDeliveries.add(delivery);
    void delivery.then(() => this.activeDeliveries.delete(delivery));
  }

  private reportDeliveryIssue(issue: DeliveryIssue): void {
    try {
      const returned: unknown = this.options.onDeliveryIssue?.(issue);
      // An async listener's rejection is swallowed too.
      if (returned instanceof Promise) returned.catch(() => undefined);
    } catch {
      // A failing listener must not turn into an unhandled rejection; the next drain reports again.
    }
  }

  /**
   * Schedules the tenant's next delivery retry (unless one is pending) with exponential backoff, and
   * returns its delay. The wait is real time, not `clock.sleep`: a test clock's `sleep` advances at
   * once, which would retry a failing consumer in a tight loop. Timers never keep the process
   * alive, and `stop()` clears them.
   */
  private scheduleRetry(tenantId: string): number | undefined {
    if (this.isStopping()) return undefined;
    const pending = this.retryTimers.get(tenantId);
    if (pending !== undefined) return undefined;
    const streak = this.retryStreaks.get(tenantId) ?? 0;
    const { baseMs, maxMs } = this.deliveryRetry;
    const delay = Math.min(maxMs, baseMs * 2 ** Math.min(streak, 30));
    this.retryStreaks.set(tenantId, streak + 1);
    const timer = setTimeout(() => {
      this.retryTimers.delete(tenantId);
      this.scheduleDelivery(tenantId);
    }, delay);
    timer.unref?.();
    this.retryTimers.set(tenantId, timer);
    return delay;
  }

  /** The tenant's deliveries caught up: no retry is needed, and the backoff starts over. */
  private clearRetry(tenantId: string): undefined {
    const timer = this.retryTimers.get(tenantId);
    if (timer !== undefined) clearTimeout(timer);
    this.retryTimers.delete(tenantId);
    this.retryStreaks.delete(tenantId);
    return undefined;
  }

  private async publishDeadLetterEvents(report: BusDeliveryReport): Promise<void> {
    if (!report.failures || report.failures.length === 0) return;
    const byTenant = new Map<string, BusDeliveryFailure[]>();
    for (const f of report.failures) {
      if (!f.deadLettered || f.eventType === EVENT_BUS_DEAD_LETTERED) continue;
      const list = byTenant.get(f.tenantId) ?? [];
      list.push(f);
      byTenant.set(f.tenantId, list);
    }
    for (const [tenantId, failures] of byTenant) {
      try {
        await this.store.commit({
          tenantId,
          events: failures.map((f) => ({
            type: EVENT_BUS_DEAD_LETTERED,
            source: KERNEL_EVENT_SOURCE,
            traceId: this.options.ids.next('tr'),
            payload: {
              consumerId: f.consumerId,
              eventSeq: f.eventSeq,
              eventType: f.eventType,
              attempts: f.attempts,
            } satisfies BusDeadLetteredPayload,
          })),
        });
      } catch {
        // Best-effort: never turn dead-letter reporting into an unhandled failure.
      }
    }
  }

  /** `Kernel.drainEvents`. */
  async drainEvents(tenantId?: string): Promise<BusDeliveryReport> {
    const report = await this.bus.drain(tenantId);
    await this.publishDeadLetterEvents(report);
    return report;
  }

  /** `Kernel.replayEvents`. */
  async replayEvents(tenantId: string, consumerId?: string): Promise<BusDeliveryReport> {
    const report = await this.bus.replayPending(tenantId, consumerId);
    await this.publishDeadLetterEvents(report);
    return report;
  }

  /** `Kernel.settleEvents`. */
  async settleEvents(): Promise<void> {
    while (this.activeDeliveries.size > 0) {
      await Promise.all([...this.activeDeliveries]);
    }
  }

  /** `Kernel.redeliverDeadLetters`. */
  async redeliverDeadLetters(
    tenantId: string,
    filter: { consumerId?: string; seqs?: readonly number[] } = {}
  ): Promise<BusDeliveryReport> {
    if (!tenantId || tenantId.trim().length === 0) {
      throw new StoreError('TENANT_REQUIRED', 'A non-empty tenantId is required to redeliver dead letters.');
    }
    const deadLetters = await this.store.listDeliveryFailures({
      tenantId,
      status: 'dead_lettered',
      ...(filter.consumerId !== undefined ? { consumerId: filter.consumerId } : {}),
    });
    const wanted = filter.seqs ? new Set(filter.seqs) : undefined;
    const byConsumer = new Map<string, number[]>();
    for (const f of deadLetters) {
      if (wanted && !wanted.has(f.seq)) continue;
      byConsumer.set(f.consumerId, [...(byConsumer.get(f.consumerId) ?? []), f.seq]);
    }
    let delivered = 0;
    const failures: BusDeliveryFailure[] = [];
    for (const [consumerId, seqs] of byConsumer) {
      const report = await this.bus.redeliver(tenantId, consumerId, seqs);
      delivered += report.delivered;
      failures.push(...(report.failures ?? []));
    }
    return { delivered, failed: failures.length, failures };
  }

  /**
   * Starts the bus's multi-process watch when automatic delivery is on and the bus can watch (boot
   * step 6).
   */
  async watchBus(): Promise<void> {
    if (this.options.eventDelivery === 'auto' && typeof this.bus.watch === 'function') {
      this.stopBusWatch = await this.bus.watch({
        onReport: (tenantId, report) => {
          if (this.isStopping()) return;
          // The dead-letter notice is a commit: counted with the deliveries settleEvents() waits for,
          // so a host reading the log after it sees the notice, and stop() never closes the store
          // under it.
          const notice = this.publishDeadLetterEvents(report);
          this.activeDeliveries.add(notice);
          void notice.then(() => this.activeDeliveries.delete(notice));
          const retryInMs = leftWorkBehind(report, false) ? this.scheduleRetry(tenantId) : this.clearRetry(tenantId);
          if (report.failed > 0 || report.roundLimitReached) {
            this.reportDeliveryIssue(retryInMs !== undefined ? { tenantId, report, retryInMs } : { tenantId, report });
          }
        },
        onTenantChanged: (tenantId) => {
          if (!this.isStopping()) this.tellEventWatchers(tenantId);
        },
        onError: (error, tenantId) => {
          if (this.isStopping()) return;
          const tid = tenantId ?? '*';
          const retryInMs = tenantId !== undefined ? this.scheduleRetry(tenantId) : undefined;
          this.reportDeliveryIssue(retryInMs !== undefined ? { tenantId: tid, error, retryInMs } : { tenantId: tid, error });
        },
      });
    }
  }

  /** Clears every pending retry and its backoff (the kernel is stopping). */
  cancelRetries(): void {
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
    this.retryStreaks.clear();
  }

  /** The bus watch's stop handle, handed over once (to the kernel's stop), or none. */
  takeBusWatch(): (() => Promise<void>) | undefined {
    const stopWatch = this.stopBusWatch;
    this.stopBusWatch = undefined;
    return stopWatch;
  }
}
