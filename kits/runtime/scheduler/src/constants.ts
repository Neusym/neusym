import type { KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const SCHEDULER_KIT: KitManifest = kitJson as KitManifest;

export const TIMERS_COLLECTION = 'timers';
/** The `queue@1` queue whose delayed jobs make timers fire (one job per timer, keyed by its id). */
export const TIMER_QUEUE = 'timers';
/**
 * `lastError` of a timer's job given back (not a failure, so no attempt is used) because the timer
 * is not due yet: the job came back early (its lease ran out) or the next tick of a repeating
 * schedule is armed on the same job.
 */
export const NOT_DUE_YET = 'timer not due yet';
/** Dead timer jobs one `fireDue` looks into at most (a timer read each, newest death first). */
export const MAX_DEAD_TIMER_JOBS_PER_SWEEP = 100;
/** Deaths in a row (since the timer last fired) after which a timer's job is not revived again. */
export const MAX_TIMER_REVIVALS = 12;
/** The revival wait starts from `retryAfterMs`, but never below this, and doubles with each death. */
export const MIN_REVIVE_BASE_MS = 1_000;
/** Ceiling on the wait before a revived timer job is leased. */
export const MAX_REVIVE_WAIT_MS = 3_600_000;
