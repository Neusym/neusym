export interface Clock {
  /** Current monotonic/logical timestamp in milliseconds since Unix epoch. */
  nowMs(): number;
  /** Current ISO-8601 UTC timestamp derived from `nowMs()`. */
  nowIso(): string;
  /**
   * Waits `ms` milliseconds of this clock's time. A test clock advances itself instead of waiting;
   * without `sleep` the kernel waits on a real timer.
   */
  sleep?(ms: number): Promise<void>;
}

export interface IdGenerator {
  /** Produces a unique identifier, optionally prefixed (e.g. `run`, `evt`). */
  next(prefix?: string): string;
}
