import type { KitManifest } from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const WORKER_POOL_KIT: KitManifest = kitJson as KitManifest;

/** `haltCode` of a task whose run kept throwing until the worker gave up. */
export const RETRIES_EXHAUSTED = 'RETRIES_EXHAUSTED';
/** Bound on remembered dead job ids so long-running watchers do not grow without limit. */
export const MAX_SETTLED_DEAD_JOBS = 1_000;
/**
 * Starts the `lastError` of a job given back because its task is `queued` again (requeued on a
 * transient refusal, or woken while the job was leased) rather than because its run failed. When
 * such a job dies (it had no attempts left), `failAbandoned` gives the task a fresh job instead of
 * failing it.
 */
export const REQUEUE_MARKER = '[requeued] ';
/** Doubling stops here; the delay is capped by `maxRetryAfterMs` long before. */
export const MAX_BACKOFF_DOUBLINGS = 30;
/**
 * With `refill`, how often a pool that has a free slot looks for a job that became ready in the
 * meantime (a requeue whose backoff ran out) while other jobs still run.
 */
export const REFILL_POLL_MS = 500;
