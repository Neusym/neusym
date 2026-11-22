export interface Clock {
  /** Current monotonic/logical timestamp in milliseconds since Unix epoch. */
  nowMs(): number;
  /** Current ISO-8601 UTC timestamp derived from `nowMs()`. */
  nowIso(): string;
}

export interface IdGenerator {
  /** Produces a unique identifier, optionally prefixed (e.g. `run`, `evt`). */
  next(prefix?: string): string;
}
