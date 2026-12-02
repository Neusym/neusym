import type { RuntimeContext } from './context.js';
import type { ConsumerStartAt, StoredEvent } from './store.js';

/** Kit-level event listener signature: the kernel always issues and binds `ctx` before invoking a kit. */
export type EventHandler = (event: StoredEvent, ctx: RuntimeContext) => Promise<void> | void;

/**
 * Bus-driver subscription callback signature (§7 #10): bus drivers deliver the stored event only;
 * the kernel alone issues and binds the handler's `RuntimeContext`.
 */
export type BusEventHandler = (event: StoredEvent) => Promise<void> | void;

/** Listening to `*` delivers every event type a kit may see. */
export const EVENT_WILDCARD = '*' as const;

/**
 * Operator object for matching a single dotted path on a `StoredEvent` inside a symbolic trigger
 * or event-router `where` clause. Every operator is pure, bounded, and deterministic (no RegExp).
 */
export interface EventFieldPredicate {
  readonly $eq?: unknown;
  readonly $ne?: unknown;
  readonly $in?: readonly unknown[];
  readonly $notIn?: readonly unknown[];
  readonly $gt?: number;
  readonly $gte?: number;
  readonly $lt?: number;
  readonly $lte?: number;
  readonly $exists?: boolean;
  readonly $prefix?: string;
  readonly $suffix?: string;
  readonly $includes?: string;
}

/**
 * Symbolic filter evaluated against a `StoredEvent`:
 * - Exact equality shorthand: `{ "payload.priority": "high" }`
 * - Operator object: `{ "payload.amount": { "$gt": 500, "$lte": 10000 } }`
 * - Logical combinators: `{ "$all": [...], "$any": [...], "$not": { ... } }`
 */
export type EventWhereClause = Readonly<Record<string, unknown>>;

const FIELD_PREDICATE_KEYS: ReadonlySet<string> = new Set([
  '$eq',
  '$ne',
  '$in',
  '$notIn',
  '$gt',
  '$gte',
  '$lt',
  '$lte',
  '$exists',
  '$prefix',
  '$suffix',
  '$includes',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isFieldPredicateObject(value: unknown): value is EventFieldPredicate {
  if (!isPlainRecord(value)) return false;
  const keys = Object.keys(value);
  return keys.length > 0 && keys.every((k) => FIELD_PREDICATE_KEYS.has(k));
}

/** Reads an own dotted path on an event or plain object without walking prototypes. */
export function readEventPath(value: unknown, path: string): unknown {
  if (typeof path !== 'string' || path.length === 0) return undefined;
  let cur: unknown = value;
  for (const segment of path.split('.')) {
    if (cur === null || typeof cur !== 'object' || !Object.hasOwn(cur, segment)) return undefined;
    cur = (cur as Record<string, unknown>)[segment];
  }
  return cur;
}

/**
 * Matches an event type against a pattern:
 * - `*` matches every event type
 * - `<prefix>.*` matches any event type starting with `<prefix>.`
 * - any other string matches exact equality
 */
export function matchesEventTypePattern(pattern: string, eventType: string): boolean {
  if (pattern === EVENT_WILDCARD) return true;
  if (pattern.endsWith('.*')) {
    const prefix = pattern.slice(0, -1); // retains trailing "."
    return eventType.startsWith(prefix);
  }
  return eventType === pattern;
}

/** Matches an event type against a single pattern and/or list of patterns. */
export function matchesEventTypeList(
  eventType: string,
  on?: string,
  onAny?: readonly string[]
): boolean {
  if (on !== undefined && matchesEventTypePattern(on, eventType)) return true;
  if (onAny !== undefined) {
    for (const pat of onAny) {
      if (matchesEventTypePattern(pat, eventType)) return true;
    }
  }
  return false;
}

function matchesFieldPredicate(actual: unknown, pred: EventFieldPredicate): boolean {
  if (Object.hasOwn(pred, '$eq') && actual !== pred.$eq) return false;
  if (Object.hasOwn(pred, '$ne') && actual === pred.$ne) return false;
  if (Object.hasOwn(pred, '$exists')) {
    const exists = actual !== undefined;
    if (exists !== Boolean(pred.$exists)) return false;
  }
  if (pred.$in !== undefined) {
    if (!Array.isArray(pred.$in) || !pred.$in.includes(actual)) return false;
  }
  if (pred.$notIn !== undefined) {
    if (!Array.isArray(pred.$notIn) || pred.$notIn.includes(actual)) return false;
  }
  if (pred.$gt !== undefined) {
    if (typeof actual !== 'number' || !Number.isFinite(actual) || !(actual > pred.$gt)) return false;
  }
  if (pred.$gte !== undefined) {
    if (typeof actual !== 'number' || !Number.isFinite(actual) || !(actual >= pred.$gte)) return false;
  }
  if (pred.$lt !== undefined) {
    if (typeof actual !== 'number' || !Number.isFinite(actual) || !(actual < pred.$lt)) return false;
  }
  if (pred.$lte !== undefined) {
    if (typeof actual !== 'number' || !Number.isFinite(actual) || !(actual <= pred.$lte)) return false;
  }
  if (pred.$prefix !== undefined) {
    if (typeof actual !== 'string' || !actual.startsWith(pred.$prefix)) return false;
  }
  if (pred.$suffix !== undefined) {
    if (typeof actual !== 'string' || !actual.endsWith(pred.$suffix)) return false;
  }
  if (pred.$includes !== undefined) {
    if (typeof actual === 'string') {
      if (!actual.includes(pred.$includes)) return false;
    } else if (Array.isArray(actual)) {
      if (!actual.includes(pred.$includes)) return false;
    } else {
      return false;
    }
  }
  return true;
}

/**
 * Evaluates a symbolic `where` clause against a `StoredEvent` (pure, deterministic, bounded depth).
 */
export function matchesEventWhere(ev: StoredEvent, where: EventWhereClause | undefined, maxDepth = 8): boolean {
  if (!where) return true;
  if (maxDepth < 0) return false;
  for (const [key, expected] of Object.entries(where)) {
    if (key === '$all') {
      if (!Array.isArray(expected)) return false;
      for (const sub of expected) {
        if (!isPlainRecord(sub) || !matchesEventWhere(ev, sub, maxDepth - 1)) return false;
      }
      continue;
    }
    if (key === '$any') {
      if (!Array.isArray(expected) || expected.length === 0) return false;
      const anyOk = expected.some((sub) => isPlainRecord(sub) && matchesEventWhere(ev, sub, maxDepth - 1));
      if (!anyOk) return false;
      continue;
    }
    if (key === '$not') {
      if (!isPlainRecord(expected)) return false;
      if (matchesEventWhere(ev, expected, maxDepth - 1)) return false;
      continue;
    }
    const actual = readEventPath(ev, key);
    if (isFieldPredicateObject(expected)) {
      if (!matchesFieldPredicate(actual, expected)) return false;
    } else if (actual !== expected) {
      return false;
    }
  }
  return true;
}

/**
 * What a handler failure does to the consumer:
 * - `block` (default): the cursor stays on the failed event, which is retried on every later
 *   delivery; nothing after it reaches this consumer until it succeeds. Right for projections,
 *   where skipping an event would leave them wrong.
 * - `dead-letter`: the event is retried up to `maxAttempts` times, then recorded as dead-lettered
 *   and passed over. Right for reactions, where one bad event must not stop all later ones.
 */
export type DeliveryFailurePolicy = 'block' | 'dead-letter';

/** Attempts a `dead-letter` subscription gives one event when it sets no `maxAttempts`. */
export const DEFAULT_MAX_DELIVERY_ATTEMPTS = 5;

export interface BusSubscription {
  consumerId: string;
  /** Event types to receive, or `['*']` to receive every event. */
  eventTypes: readonly string[];
  handler: BusEventHandler;
  /** Where this consumer starts the first time a store sees it (default `beginning`). */
  startAt?: ConsumerStartAt;
  /** What a handler failure does (default `block`). */
  onFailure?: DeliveryFailurePolicy;
  /** For `dead-letter`: failed attempts before the event is set aside (default `DEFAULT_MAX_DELIVERY_ATTEMPTS`). */
  maxAttempts?: number;
}

export interface BusDeliveryFailure {
  tenantId: string;
  consumerId: string;
  eventSeq: number;
  eventType: string;
  message: string;
  /**
   * Failed deliveries of this event to this consumer so far, this one included. 0 when the handler
   * succeeded but the store refused to save the cursor: the event is delivered again later.
   */
  attempts: number;
  /** True when this failure set the event aside and the consumer moved on. */
  deadLettered: boolean;
}

export interface BusDeliveryReport {
  delivered: number;
  failed: number;
  /** One entry per failed delivery, so a failing handler is never silent. */
  failures?: readonly BusDeliveryFailure[];
  /**
   * Set when delivery stopped at the driver's round limit while handlers were still producing
   * events: most likely an event loop. What is left is delivered on the next drain.
   */
  roundLimitReached?: boolean;
  /**
   * Set when another bus on the same store took the tenant's delivery over (it drains it now):
   * this one stopped at its next step without counting a failure or moving a cursor.
   */
  yielded?: boolean;
}

/**
 * Kernel-slot event delivery interface implemented by `drivers/bus/*`.
 * Delivers events strictly from the store's append-only event log using per-subscriber cursors.
 *
 * Every driver delivers at least once, in `seq` order per consumer, and:
 * - delivers until quiet: events committed by handlers during a drain are delivered in the same
 *   drain, whatever order the consumers subscribed in;
 * - runs one delivery at a time per tenant, so concurrent drains never deliver an event twice: in one
 *   process they queue, and across processes sharing a store the latest delivery holds the tenant and
 *   an earlier one yields (`yielded`) without counting failures or moving cursors;
 * - follows each subscription's `startAt` and `onFailure`.
 */
export interface BusWatchOptions {
  /** Fallback poll interval (ms) used to catch events missed before LISTEN opened or after crashes. */
  readonly pollIntervalMs?: number;
  /** Called after each tenant delivery that delivered events or encountered failures. */
  readonly onReport?: (tenantId: string, report: BusDeliveryReport) => void;
  /** Called if a background delivery throws unexpectedly. */
  readonly onError?: (error: unknown, tenantId?: string) => void;
  /**
   * Called with a tenant whose event log may have grown, as soon as the watcher learns of it (a
   * notification from any process sharing the store, or its fallback scan), before it delivers. A
   * hint for hosts that show the log live: it may repeat, or name a tenant with nothing new.
   */
  readonly onTenantChanged?: (tenantId: string) => void;
}

export interface BusSlot {
  subscribe(subscription: BusSubscription): void;
  /** Registers every subscription with the store; the kernel calls it once at boot, after subscribing. */
  start?(): Promise<void>;
  /**
   * Optional multi-process background watcher (for example Postgres LISTEN/NOTIFY + leased fallback
   * sweeps). A kernel booted with `eventDelivery: 'auto'` starts it automatically after kits start
   * and stops it during `kernel.stop()`.
   */
  watch?(options?: BusWatchOptions): Promise<() => Promise<void>>;
  replayPending(tenantId: string, consumerId?: string): Promise<BusDeliveryReport>;
  drain(tenantId?: string): Promise<BusDeliveryReport>;
  /**
   * Delivers events one consumer set aside (dead-lettered) to it again, out of order: all of them, or
   * those at `seqs`. A success drops the failure record; a failure counts one more attempt and the
   * event stays dead-lettered. The consumer's cursor never moves. Runs in the tenant's delivery queue.
   */
  redeliver(tenantId: string, consumerId: string, seqs?: readonly number[]): Promise<BusDeliveryReport>;
  /** Waits for deliveries in progress, then releases the driver. */
  close?(): Promise<void>;
}
