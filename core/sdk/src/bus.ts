import type { RuntimeContext } from './context.js';
import type { ConsumerStartAt, StoredEvent } from './store.js';

/** Kit-level event listener signature: the kernel always issues and binds `ctx` before invoking a kit. */
export type EventHandler = (event: StoredEvent, ctx: RuntimeContext) => Promise<void> | void;

/**
 * Bus-engine subscription callback signature (§7 #10): bus engines deliver the stored event only;
 * the kernel alone issues and binds the handler's `RuntimeContext`.
 */
export type BusEventHandler = (event: StoredEvent) => Promise<void> | void;

/** Listening to `*` delivers every event type a kit may see. */
export const EVENT_WILDCARD = '*' as const;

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
   * Set when delivery stopped at the engine's round limit while handlers were still producing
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
 * Kernel-slot event delivery interface implemented by `engines/bus/*`.
 * Delivers events strictly from the store's append-only event log using per-subscriber cursors.
 *
 * Every engine delivers at least once, in `seq` order per consumer, and:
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
  /** Waits for deliveries in progress, then releases the engine. */
  close?(): Promise<void>;
}
