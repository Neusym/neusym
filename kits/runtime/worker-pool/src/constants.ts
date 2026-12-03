import type { KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const WORKER_POOL_KIT: KitManifest = kitJson as KitManifest;

/** Durable per-tenant collection storing wake origins across multi-process workers. */
export const WORKER_WAKE_ORIGINS_COLLECTION = 'worker_wake_origins' as const;

/** Default urgency -> numeric priority mapping (0..100). */
export const DEFAULT_PRIORITY_BY_URGENCY = Object.freeze({
  low: 25,
  normal: 50,
  high: 75,
  critical: 95,
});

/** Default drain timeout in ms. */
export const DEFAULT_DRAIN_TIMEOUT_MS = 10_000;

/** `haltCode` of a task whose run kept throwing until the worker gave up. */
export const RETRIES_EXHAUSTED = 'RETRIES_EXHAUSTED';
/**
 * Dead jobs one sweep looks into per queue (a task read each, newest death first); the rest wait for
 * the next call, so a backlog (after a restart, say) never stalls one `runPending`.
 */
export const MAX_DEAD_JOBS_PER_SWEEP = 200;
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
/** Durable per-tenant collection holding each deferred kit job's payload and origin, by job id. */
export const WORKER_KIT_JOBS_COLLECTION = 'worker_kit_jobs' as const;
/**
 * How long a deferred kit job waits, given back without counting an attempt, while the other job of
 * its key is running: it runs after that one, so it sees every change made while that one ran.
 */
export const JOB_BEHIND_RUNNING_DELAY_MS = 1000;
/**
 * How long a job record written by a defer that has not yet bound it to its queue job counts as a
 * waiting job of its key (and holds a worker that leased the job back). A defer that died between
 * writing the record and binding it leaves it unbound; after this, the job is bound by its worker.
 */
export const DEFER_BIND_GRACE_MS = 60_000;
/** Tries one defer makes when another defer of the same key, or a job under the same fresh key, got in first. */
export const MAX_DEFER_TRIES = 5;
