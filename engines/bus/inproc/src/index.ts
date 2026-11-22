import {
  BUS_CONTRACT,
  type BusDeliveryReport,
  type BusEngine,
  type BusSubscription,
} from '@nsym/contract-bus';
import { STORE_PORT } from '@nsym/contract-store';
import {
  DEFAULT_MAX_DELIVERY_ATTEMPTS,
  EVENT_WILDCARD,
  type BusDeliveryFailure,
  type Clock,
  type ConsumerStartAt,
  type DeliveryFailurePolicy,
  type EngineDefinition,
  type EngineManifest,
  type EventHandler,
  type IdGenerator,
  type RuntimeContext,
  type StoredEvent,
  type StoreSlot,
  type WorkspaceLevel,
} from '@nsym/sdk';
import engineJson from '../engine.json' with { type: 'json' };

export const INPROC_BUS_MANIFEST: EngineManifest = engineJson as EngineManifest;

/** Events read from the log per page. */
const DEFAULT_PAGE_SIZE = 256;
/**
 * Delivery rounds one drain makes. A round only follows another when handlers committed events
 * during it, so this bounds the length of an event chain one drain follows, not the events it delivers.
 */
const DEFAULT_MAX_ROUNDS = 32;

export interface InprocBusOptions {
  store: StoreSlot;
  clock: Clock;
  ids: IdGenerator;
  /** Informational `ctx.level` for event handlers. Enforcement always uses the kernel's own level. */
  level?: WorkspaceLevel;
  /** Events read from the log per page (default 256). One cursor write covers a whole page. */
  pageSize?: number;
  /** Rounds one drain makes before it stops and reports `roundLimitReached` (default 32). */
  maxRounds?: number;
}

interface Consumer {
  readonly consumerId: string;
  readonly eventTypes: ReadonlySet<string>;
  readonly handler: EventHandler;
  readonly startAt: ConsumerStartAt;
  readonly onFailure: DeliveryFailurePolicy;
  readonly maxAttempts: number;
  /** The seq this consumer starts after, once the store has registered it. */
  startSeq?: Promise<number>;
}

/** What one pass over one consumer's pending events did. */
interface ConsumerPass {
  delivered: number;
  /** The cursor moved: something was delivered, passed over or dead-lettered. */
  advanced: boolean;
  failures: BusDeliveryFailure[];
  /** The consumer stopped on a failed event it keeps retrying (`block`, or attempts left). */
  blocked: boolean;
}

function matches(consumer: Consumer, eventType: string): boolean {
  return consumer.eventTypes.has(EVENT_WILDCARD) || consumer.eventTypes.has(eventType);
}

function mergeReports(reports: readonly BusDeliveryReport[]): BusDeliveryReport {
  const failures = reports.flatMap((r) => r.failures ?? []);
  return {
    delivered: reports.reduce((n, r) => n + r.delivered, 0),
    failed: failures.length,
    failures,
    ...(reports.some((r) => r.roundLimitReached) ? { roundLimitReached: true } : {}),
  };
}

function positiveInt(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1) throw new Error(`bus-inproc: ${name} must be a positive integer, got ${value}.`);
  return value;
}

/**
 * Single-process event bus backed strictly by the store's append-only `events` log and
 * per-subscriber `event_cursors`.
 *
 * Delivery runs one tenant at a time (concurrent drains of a tenant queue up rather than deliver an
 * event twice) and repeats rounds until no consumer moves, so an event a handler commits reaches
 * every listener in the same drain whatever order they subscribed in. Each consumer reads the log a
 * page at a time and saves its cursor once per page, not once per event.
 */
export class InprocBus implements BusEngine {
  private readonly consumers: Consumer[] = [];
  /** Per tenant: the tail of the delivery queue (never rejects). */
  private readonly lanes = new Map<string, Promise<void>>();
  /** Tenants a delivery left with work it could not finish (a blocked consumer, the round limit). */
  private readonly backlog = new Set<string>();
  /** Every event at or below this seq was looked at by a full drain. */
  private scannedSeq = 0;
  private readonly pageSize: number;
  private readonly maxRounds: number;

  constructor(private readonly options: InprocBusOptions) {
    this.pageSize = positiveInt(options.pageSize, DEFAULT_PAGE_SIZE, 'pageSize');
    this.maxRounds = positiveInt(options.maxRounds, DEFAULT_MAX_ROUNDS, 'maxRounds');
  }

  subscribe(subscription: BusSubscription): void {
    if (this.consumers.some((c) => c.consumerId === subscription.consumerId)) {
      throw new Error(`bus-inproc: consumer "${subscription.consumerId}" is already subscribed (each consumer has one cursor).`);
    }
    this.consumers.push({
      consumerId: subscription.consumerId,
      eventTypes: new Set(subscription.eventTypes),
      handler: subscription.handler,
      startAt: subscription.startAt ?? 'beginning',
      onFailure: subscription.onFailure ?? 'block',
      maxAttempts: positiveInt(subscription.maxAttempts, DEFAULT_MAX_DELIVERY_ATTEMPTS, 'maxAttempts'),
    });
  }

  async start(): Promise<void> {
    await Promise.all(this.consumers.map((c) => this.startSeqOf(c)));
  }

  replayPending(tenantId: string, consumerId?: string): Promise<BusDeliveryReport> {
    const targets = consumerId ? this.consumers.filter((c) => c.consumerId === consumerId) : this.consumers;
    return this.inLane(tenantId, () => this.deliver(tenantId, targets, consumerId === undefined));
  }

  async drain(tenantId?: string): Promise<BusDeliveryReport> {
    if (tenantId !== undefined) return this.replayPending(tenantId);

    // Only tenants with events this bus has not looked at yet, plus those left with unfinished work:
    // never a read of the whole log.
    const scan = await this.options.store.scanEventTenants(this.scannedSeq);
    const tenants = [...new Set([...this.backlog, ...scan.tenantIds])].sort();
    const reports: BusDeliveryReport[] = [];
    for (const t of tenants) reports.push(await this.replayPending(t));
    this.scannedSeq = Math.max(this.scannedSeq, scan.headSeq);
    return mergeReports(reports);
  }

  redeliver(tenantId: string, consumerId: string, seqs?: readonly number[]): Promise<BusDeliveryReport> {
    const consumer = this.consumers.find((c) => c.consumerId === consumerId);
    if (!consumer) return Promise.reject(new Error(`bus-inproc: no consumer "${consumerId}" is subscribed.`));
    return this.inLane(tenantId, async () => {
      const { store } = this.options;
      const wanted = seqs ? new Set(seqs) : undefined;
      const deadLetters = (await store.listDeliveryFailures({ tenantId, consumerId, status: 'dead_lettered' })).filter(
        (f) => !wanted || wanted.has(f.seq)
      );
      let delivered = 0;
      const failures: BusDeliveryFailure[] = [];
      for (const dead of deadLetters) {
        const [ev] = await store.readEvents({ tenantId, afterSeq: dead.seq - 1, limit: 1 });
        if (!ev || ev.seq !== dead.seq) {
          throw new Error(`bus-inproc: dead-lettered event #${dead.seq} of tenant "${tenantId}" is missing from the log.`);
        }
        try {
          await consumer.handler(ev, this.contextFor(ev));
        } catch (err) {
          const record = await store.recordDeliveryFailure({
            tenantId,
            consumerId,
            seq: ev.seq,
            eventId: ev.id,
            eventType: ev.type,
            message: err instanceof Error ? err.message : String(err),
          });
          failures.push({
            tenantId,
            consumerId,
            eventSeq: ev.seq,
            eventType: ev.type,
            message: record.message,
            attempts: record.attempts,
            deadLettered: true,
          });
          continue;
        }
        await store.resolveDeliveryFailure(tenantId, consumerId, ev.seq);
        delivered++;
      }
      return { delivered, failed: failures.length, failures };
    });
  }

  async close(): Promise<void> {
    await Promise.all([...this.lanes.values()]);
  }

  /** Runs `work` after every delivery already queued for the tenant. */
  private inLane<T>(tenantId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.lanes.get(tenantId) ?? Promise.resolve();
    const run = previous.then(work);
    const tail = run.then(
      () => undefined,
      () => undefined
    );
    this.lanes.set(tenantId, tail);
    void tail.then(() => {
      if (this.lanes.get(tenantId) === tail) this.lanes.delete(tenantId);
    });
    return run;
  }

  private startSeqOf(consumer: Consumer): Promise<number> {
    consumer.startSeq ??= this.options.store.registerConsumer(consumer.consumerId, consumer.startAt);
    return consumer.startSeq;
  }

  /** Delivers rounds until no consumer moves (or the round limit), skipping consumers that blocked. */
  private async deliver(tenantId: string, targets: readonly Consumer[], allConsumers: boolean): Promise<BusDeliveryReport> {
    let delivered = 0;
    const failures: BusDeliveryFailure[] = [];
    const blocked = new Set<Consumer>();
    let roundLimitReached = false;

    for (let round = 1; ; round++) {
      let progressed = false;
      for (const consumer of targets) {
        if (blocked.has(consumer)) continue;
        const pass = await this.deliverTo(tenantId, consumer);
        delivered += pass.delivered;
        failures.push(...pass.failures);
        if (pass.blocked) blocked.add(consumer);
        if (pass.advanced) progressed = true;
      }
      if (!progressed) break;
      if (round >= this.maxRounds) {
        roundLimitReached = await this.anyPending(
          tenantId,
          targets.filter((c) => !blocked.has(c))
        );
        break;
      }
    }

    if (blocked.size > 0 || roundLimitReached) this.backlog.add(tenantId);
    else if (allConsumers) this.backlog.delete(tenantId);

    return {
      delivered,
      failed: failures.length,
      failures,
      ...(roundLimitReached ? { roundLimitReached } : {}),
    };
  }

  private async deliverTo(tenantId: string, consumer: Consumer): Promise<ConsumerPass> {
    const { store } = this.options;
    const startSeq = await this.startSeqOf(consumer);
    let saved = Math.max(await store.getCursor(tenantId, consumer.consumerId), startSeq);
    /** Highest seq handled or passed over; saved at the end of each page. */
    let done = saved;
    /** The event `done` points at. */
    let last: StoredEvent | undefined;
    let delivered = 0;
    let advanced = false;
    const failures: BusDeliveryFailure[] = [];

    /**
     * Saves the cursor at `done`. A store that refuses the write is reported as a failure of the last
     * event handled (attempts 0: the handler succeeded): it is delivered again on the next drain.
     */
    const save = async (): Promise<BusDeliveryFailure | undefined> => {
      if (done <= saved || !last) return undefined;
      try {
        await store.advanceCursor(tenantId, consumer.consumerId, done);
      } catch (err) {
        return {
          tenantId,
          consumerId: consumer.consumerId,
          eventSeq: last.seq,
          eventType: last.type,
          message: `cursor not saved: ${err instanceof Error ? err.message : String(err)}`,
          attempts: 0,
          deadLettered: false,
        };
      }
      saved = done;
      advanced = true;
      return undefined;
    };

    for (;;) {
      const page = await store.readEvents({ tenantId, afterSeq: done, limit: this.pageSize });
      for (const ev of page) {
        if (!matches(consumer, ev.type)) {
          done = ev.seq;
          last = ev;
          continue;
        }
        try {
          await consumer.handler(ev, this.contextFor(ev));
          done = ev.seq;
          last = ev;
          delivered++;
        } catch (err) {
          // Keep what succeeded before the failure, then count the failure (never silent).
          const unsaved = await save();
          if (unsaved) return { delivered, advanced, failures: [...failures, unsaved], blocked: true };
          const record = await store.recordDeliveryFailure(
            {
              tenantId,
              consumerId: consumer.consumerId,
              seq: ev.seq,
              eventId: ev.id,
              eventType: ev.type,
              message: err instanceof Error ? err.message : String(err),
            },
            consumer.onFailure === 'dead-letter' ? { deadLetterAfter: consumer.maxAttempts } : {}
          );
          const deadLettered = record.status === 'dead_lettered';
          failures.push({
            tenantId,
            consumerId: consumer.consumerId,
            eventSeq: ev.seq,
            eventType: ev.type,
            message: record.message,
            attempts: record.attempts,
            deadLettered,
          });
          if (!deadLettered) return { delivered, advanced, failures, blocked: true };
          // The store moved the cursor past the dead-lettered event in the same step.
          done = saved = ev.seq;
          last = ev;
          advanced = true;
        }
      }
      const unsaved = await save();
      if (unsaved) return { delivered, advanced, failures: [...failures, unsaved], blocked: true };
      if (page.length < this.pageSize) break;
    }
    return { delivered, advanced, failures, blocked: false };
  }

  private async anyPending(tenantId: string, consumers: readonly Consumer[]): Promise<boolean> {
    for (const consumer of consumers) {
      const cursor = Math.max(
        await this.options.store.getCursor(tenantId, consumer.consumerId),
        await this.startSeqOf(consumer)
      );
      const next = await this.options.store.readEvents({ tenantId, afterSeq: cursor, limit: 1 });
      if (next.length > 0) return true;
    }
    return false;
  }

  /** A plain context for the event; the kernel binds it (tenant, actor, cause) before a kit sees it. */
  private contextFor(ev: StoredEvent): RuntimeContext {
    return {
      tenantId: ev.tenantId,
      traceId: ev.traceId,
      mode: ev.mode ?? 'live',
      level: this.options.level ?? 'empty',
      nowMs: () => this.options.clock.nowMs(),
      nowIso: () => this.options.clock.nowIso(),
      nextId: (prefix?: string) => this.options.ids.next(prefix),
    };
  }
}

export function createInprocBus(options: InprocBusOptions): InprocBus {
  return new InprocBus(options);
}

export const inprocBusEngine: EngineDefinition<InprocBus> = {
  manifest: INPROC_BUS_MANIFEST,
  contract: BUS_CONTRACT,
  create(env, config) {
    return new InprocBus({
      store: env.requireEngine<StoreSlot>(STORE_PORT),
      clock: env.clock,
      ids: env.ids,
      level: env.runtime?.level as WorkspaceLevel | undefined,
      ...(typeof config.pageSize === 'number' ? { pageSize: config.pageSize } : {}),
      ...(typeof config.maxRounds === 'number' ? { maxRounds: config.maxRounds } : {}),
    });
  },
};

export default inprocBusEngine;
