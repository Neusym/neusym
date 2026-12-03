import {
  BUS_CONTRACT,
  type BusDeliveryReport,
  type BusDriver,
  type BusSubscription,
} from '@neusym/contract-bus';
import { STORE_PORT } from '@neusym/contract-store';
import {
  DEFAULT_MAX_DELIVERY_ATTEMPTS,
  EVENT_WILDCARD,
  type BusDeliveryFailure,
  type BusEventHandler,
  type Clock,
  type ConsumerStartAt,
  type DeliveryFailurePolicy,
  type DeliveryFailureRecord,
  type DriverDefinition,
  type DriverManifest,
  type FenceCheck,
  type IdGenerator,
  type StoredEvent,
  type StoreSlot,
  type WorkspaceLevel,
} from '@neusym/sdk';
import driverJson from '../driver.json' with { type: 'json' };

export const INPROC_BUS_MANIFEST: DriverManifest = driverJson as DriverManifest;

/** Events read from the log per page. */
const DEFAULT_PAGE_SIZE = 256;
/**
 * Delivery rounds one drain makes. A round only follows another when handlers committed events
 * during it, so this bounds the length of an event chain one drain follows, not the events it delivers.
 */
const DEFAULT_MAX_ROUNDS = 32;

/**
 * The fence a bus takes in a tenant's fence namespace for each delivery of that tenant's events (kits'
 * fences are namespaced `kit:<id>:`, so none can take it). The latest delivery to take it holds the
 * tenant: an earlier one, in another bus on the same store, stops at its next step.
 */
export const DELIVERY_FENCE_SCOPE = 'bus:delivery';

/** A delivery report, plus whether this bus stopped because another one took the tenant over. */
export interface InprocDeliveryReport extends BusDeliveryReport {
  /**
   * Another bus on the same store (another process) started delivering this tenant's events, so this
   * one stopped and left the rest to it: from the takeover on, it counted no failure and saved no cursor.
   */
  yielded?: boolean;
}

export interface InprocBusOptions {
  store: StoreSlot;
  /** @deprecated Unused since §7 #10 (kernel alone issues handler contexts); kept optional for caller compatibility. */
  clock?: Clock;
  /** @deprecated Unused since §7 #10; kept optional for caller compatibility. */
  ids?: IdGenerator;
  /** @deprecated Unused since §7 #10; kept optional for caller compatibility. */
  level?: WorkspaceLevel;
  /** Events read from the log per page (default 256). One cursor write covers the events of a page a consumer passes over. */
  pageSize?: number;
  /** Rounds one drain makes before it stops and reports `roundLimitReached` (default 32). */
  maxRounds?: number;
}

interface Consumer {
  readonly consumerId: string;
  readonly eventTypes: ReadonlySet<string>;
  readonly handler: BusEventHandler;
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
  /** Another bus took the tenant over: this delivery stops. */
  yielded: boolean;
}

/** This bus's hold on one tenant's delivery: the delivery fence at the epoch it took. */
interface Claim {
  readonly tenantId: string;
  readonly fence: FenceCheck;
}

const YIELDED = Symbol('yielded');

function isFenceStale(err: unknown): boolean {
  return (err as { code?: unknown } | undefined)?.code === 'FENCE_STALE';
}

function matches(consumer: Consumer, eventType: string): boolean {
  return consumer.eventTypes.has(EVENT_WILDCARD) || consumer.eventTypes.has(eventType);
}

function mergeReports(reports: readonly InprocDeliveryReport[]): InprocDeliveryReport {
  const failures = reports.flatMap((r) => r.failures ?? []);
  return {
    delivered: reports.reduce((n, r) => n + r.delivered, 0),
    failed: failures.length,
    failures,
    ...(reports.some((r) => r.roundLimitReached) ? { roundLimitReached: true } : {}),
    ...(reports.some((r) => r.yielded) ? { yielded: true } : {}),
  };
}

function positiveInt(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1) throw new Error(`bus-inproc: ${name} must be a positive integer, got ${value}.`);
  return value;
}

/**
 * Event bus backed strictly by the store's append-only `events` log and per-subscriber
 * `event_cursors`, for one process or several sharing one local store.
 *
 * Delivery runs one tenant at a time (concurrent drains of a tenant queue up rather than deliver an
 * event twice) and repeats rounds until no consumer moves, so an event a handler commits reaches
 * every listener in the same drain whatever order they subscribed in. Each consumer reads the log a
 * page at a time; its cursor is saved after each event it handles (review #30, below) and once per
 * page for the events it passes over, not once per event read.
 *
 * Across buses on one store (`neusym work --watch` beside `neusym run`), each delivery first takes the
 * tenant's delivery fence (`DELIVERY_FENCE_SCOPE`). It checks the fence before every handler call (a
 * cursor save or failure count under the fence since the previous call is that check), and saves
 * cursors and counts failures only under it, so once a later delivery takes the tenant over
 * the earlier one stops (`yielded`) without counting a failure: a `dead-letter` consumer still gets
 * `maxAttempts` attempts in all. The later delivery reads every event committed before it took the
 * fence, so nothing is left behind. `redeliver` takes no fence: it moves no cursor, and touches only
 * dead-lettered events, which ordinary delivery has passed.
 */
export class InprocBus implements BusDriver {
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

  replayPending(tenantId: string, consumerId?: string): Promise<InprocDeliveryReport> {
    const targets = consumerId ? this.consumers.filter((c) => c.consumerId === consumerId) : this.consumers;
    return this.inLane(tenantId, () => this.deliver(tenantId, targets, consumerId === undefined));
  }

  async drain(tenantId?: string): Promise<InprocDeliveryReport> {
    if (tenantId !== undefined) return this.replayPending(tenantId);

    // Only tenants with events this bus has not looked at yet, plus those left with unfinished work:
    // never a read of the whole log.
    const scan = await this.options.store.scanEventTenants(this.scannedSeq);
    const tenants = [...new Set([...this.backlog, ...scan.tenantIds])].sort();
    const reports: InprocDeliveryReport[] = [];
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
          await consumer.handler(ev);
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

  /**
   * Takes the tenant's delivery fence, cutting off a delivery of it already running in another bus on
   * the same store. In this bus, deliveries of a tenant run one after another, so it never cuts off its own.
   */
  private async claim(tenantId: string): Promise<Claim> {
    const epoch = await this.options.store.acquireFence(tenantId, DELIVERY_FENCE_SCOPE);
    return { tenantId, fence: { scope: DELIVERY_FENCE_SCOPE, epoch } };
  }

  private async holds(claim: Claim): Promise<boolean> {
    return (await this.options.store.getFenceEpoch(claim.tenantId, claim.fence.scope)) === claim.fence.epoch;
  }

  /** Delivers rounds until no consumer moves (or the round limit), skipping consumers that blocked. */
  private async deliver(tenantId: string, targets: readonly Consumer[], allConsumers: boolean): Promise<InprocDeliveryReport> {
    // review #30: a drain with nothing to deliver never takes the fence, so an idle bus does not cut
    // off another bus on the same store in the middle of its delivery.
    if (!(await this.anyPending(tenantId, targets))) {
      if (allConsumers) this.backlog.delete(tenantId);
      return { delivered: 0, failed: 0, failures: [] };
    }
    const claim = await this.claim(tenantId);
    let delivered = 0;
    const failures: BusDeliveryFailure[] = [];
    const blocked = new Set<Consumer>();
    let roundLimitReached = false;
    let yielded = false;

    rounds: for (let round = 1; ; round++) {
      let progressed = false;
      for (const consumer of targets) {
        if (blocked.has(consumer)) continue;
        const pass = await this.deliverTo(claim, consumer);
        delivered += pass.delivered;
        failures.push(...pass.failures);
        if (pass.yielded) {
          yielded = true;
          break rounds;
        }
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

    // Looked at again by the next full drain; a tenant taken over too, in case its new holder stops
    if (blocked.size > 0 || roundLimitReached || yielded) this.backlog.add(tenantId);
    else if (allConsumers) this.backlog.delete(tenantId);

    return {
      delivered,
      failed: failures.length,
      failures,
      ...(roundLimitReached ? { roundLimitReached } : {}),
      ...(yielded ? { yielded } : {}),
    };
  }

  private async deliverTo(claim: Claim, consumer: Consumer): Promise<ConsumerPass> {
    const { store } = this.options;
    const { tenantId, fence } = claim;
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
     * A write under the claim (a cursor save, a failure count) succeeded since the last handler ran,
     * so the claim is known to hold without reading the fence again before the next handler.
     */
    let verified = false;

    /**
     * Saves the cursor at `done`, under the claim (`YIELDED` once another bus took the tenant over). A
     * store that refuses the write otherwise is reported as a failure of the last event handled
     * (attempts 0: the handler succeeded): it is delivered again on the next drain.
     */
    const save = async (): Promise<BusDeliveryFailure | typeof YIELDED | undefined> => {
      if (done <= saved || !last) return undefined;
      try {
        await store.advanceCursor(tenantId, consumer.consumerId, done, { fence });
        verified = true;
      } catch (err) {
        if (isFenceStale(err)) return YIELDED;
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

    /** Ends the pass: taken over by another bus (`YIELDED`), or blocked on a cursor save the store refused. */
    const stop = (unsaved: BusDeliveryFailure | typeof YIELDED): ConsumerPass =>
      unsaved === YIELDED
        ? { delivered, advanced, failures, blocked: false, yielded: true }
        : { delivered, advanced, failures: [...failures, unsaved], blocked: true, yielded: false };

    for (;;) {
      const page = await store.readEvents({ tenantId, afterSeq: done, limit: this.pageSize });
      for (const ev of page) {
        if (!matches(consumer, ev.type)) {
          done = ev.seq;
          last = ev;
          continue;
        }
        // Taken over by another bus: the event is its to deliver now. The fence is read only when no
        // write under the claim confirmed it since the last handler ran.
        if (!verified && !(await this.holds(claim))) return stop(YIELDED);
        verified = false;
        try {
          await consumer.handler(ev);
          done = ev.seq;
          last = ev;
          delivered++;
        } catch (err) {
          // Keep what succeeded before the failure, then count the failure (never silent).
          const unsaved = await save();
          if (unsaved === YIELDED) return stop(YIELDED);
          if (unsaved) {
            // Also report the handler failure alongside the cursor-save failure so neither is lost.
            const handlerFailure: BusDeliveryFailure = {
              tenantId,
              consumerId: consumer.consumerId,
              eventSeq: ev.seq,
              eventType: ev.type,
              message: err instanceof Error ? err.message : String(err),
              attempts: 1,
              deadLettered: false,
            };
            return { delivered, advanced, failures: [...failures, unsaved, handlerFailure], blocked: true, yielded: false };
          }
          let record: DeliveryFailureRecord;
          try {
            record = await store.recordDeliveryFailure(
              {
                tenantId,
                consumerId: consumer.consumerId,
                seq: ev.seq,
                eventId: ev.id,
                eventType: ev.type,
                message: err instanceof Error ? err.message : String(err),
              },
              consumer.onFailure === 'dead-letter' ? { deadLetterAfter: consumer.maxAttempts, fence } : { fence }
            );
          } catch (recordErr) {
            // Taken over while the handler ran: the attempt is the new holder's to count
            if (isFenceStale(recordErr)) return stop(YIELDED);
            throw recordErr;
          }
          verified = true;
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
          if (!deadLettered) return { delivered, advanced, failures, blocked: true, yielded: false };
          // The store moved the cursor past the dead-lettered event in the same step.
          done = saved = ev.seq;
          last = ev;
          advanced = true;
        }
        // review #30: the cursor is saved after every handled event (a no-op after a dead letter,
        // which the store already passed), so a bus that takes the tenant over repeats at most the
        // event in flight, and two buses taking turns both make progress.
        const unsavedAfterEvent = await save();
        if (unsavedAfterEvent) return stop(unsavedAfterEvent);
      }
      const unsaved = await save();
      if (unsaved) return stop(unsaved);
      if (page.length < this.pageSize) break;
    }
    return { delivered, advanced, failures, blocked: false, yielded: false };
  }

  /** Whether any of `consumers` has an event it listens to after its cursor (review #33: not just any event). */
  private async anyPending(tenantId: string, consumers: readonly Consumer[]): Promise<boolean> {
    for (const consumer of consumers) {
      const cursor = Math.max(
        await this.options.store.getCursor(tenantId, consumer.consumerId),
        await this.startSeqOf(consumer)
      );
      const next = await this.options.store.readEvents({
        tenantId,
        afterSeq: cursor,
        limit: 1,
        ...(consumer.eventTypes.has(EVENT_WILDCARD) ? {} : { types: [...consumer.eventTypes] }),
      });
      if (next.length > 0) return true;
    }
    return false;
  }
}

export function createInprocBus(options: InprocBusOptions): InprocBus {
  return new InprocBus(options);
}

export const inprocBusDriver: DriverDefinition<InprocBus> = {
  manifest: INPROC_BUS_MANIFEST,
  contract: BUS_CONTRACT,
  create(env, config) {
    return new InprocBus({
      store: env.requireDriver<StoreSlot>(STORE_PORT),
      ...(typeof config.pageSize === 'number' ? { pageSize: config.pageSize } : {}),
      ...(typeof config.maxRounds === 'number' ? { maxRounds: config.maxRounds } : {}),
    });
  },
};

export default inprocBusDriver;
