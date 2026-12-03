import { stableHash } from '@neusym/sdk';
import { CODE_CAS_CONFLICT, storeErrorCodeOf } from './store-codes.js';

/**
 * True when `err` is a store compare-and-swap conflict (`CAS_CONFLICT`): the document changed
 * between the read and the write. Read by code, not by class: in a kit running in a worker isolate,
 * a store error comes back over the isolate's channel as a plain `Error` carrying the code, never
 * a `StoreError`, so `err instanceof StoreError` misses it there.
 */
export function isCasConflict(err: unknown): boolean {
  return storeErrorCodeOf(err) === CODE_CAS_CONFLICT;
}

/**
 * Waits before CAS attempt `attempt + 1`: a jittered backoff, growing with `attempt` up to 150 ms.
 * The jitter is a hash of `seed` and `attempt`, not a random number, so a replay waits the same and
 * concurrent writers with different seeds (`${ctx.runId ?? ctx.taskId ?? ctx.traceId}:${docId}`)
 * still spread apart.
 */
export async function casRetryDelay(attempt: number, seed: string): Promise<void> {
  const capMs = Math.min(150, 25 * Math.pow(1.5, Math.min(attempt, 6)));
  const bucket = parseInt(stableHash([seed, attempt]).slice(0, 8), 16) / 0x1_0000_0000;
  const delayMs = 2 + Math.floor(bucket * Math.max(1, capMs - 1));
  await new Promise<void>((resolve) => {
    setTimeout(resolve, delayMs);
  });
}

export interface CasRetryOptions {
  /** How many times `attempt` may run, the first included: a positive integer. */
  readonly attempts: number;
  /** Seeds the backoff between attempts (see `casRetryDelay`). */
  readonly seed: string;
}

/**
 * Runs `attempt` (a read, then a write that expects the version it read) until it settles without a
 * CAS conflict, waiting `casRetryDelay` between tries. Any other error ends it at once; a conflict on
 * the last allowed attempt is rethrown. `attempt` gets its 0-based number.
 */
export async function withCasRetry<T>(options: CasRetryOptions, attempt: (n: number) => Promise<T>): Promise<T> {
  if (!Number.isInteger(options.attempts) || options.attempts < 1) {
    throw new RangeError(`withCasRetry: attempts must be a positive integer, got ${String(options.attempts)}.`);
  }
  for (let n = 0; ; n++) {
    try {
      return await attempt(n);
    } catch (err) {
      if (!isCasConflict(err) || n + 1 >= options.attempts) throw err;
      await casRetryDelay(n, options.seed);
    }
  }
}
