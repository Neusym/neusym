/** A rate limiter's answer for one request: go on, or wait this long before trying again. */
export type RateLimitDecision = { readonly allowed: true } | { readonly allowed: false; readonly retryAfterMs: number };

/**
 * Counts requests per bucket key (`ip:<address>`, `principal:<tenant>:<actor>`,
 * `webhook:<source>:<address>`, with an empty source for every name no webhook source is configured
 * as, so a client cannot mint buckets by naming sources). The server asks once per request and bucket. The default keeps its
 * counts in this process; one backed by a store every replica shares (Redis and the like) makes the
 * limit hold across replicas.
 */
export interface ServerRateLimiter {
  hit(key: string, nowMs: number): RateLimitDecision | Promise<RateLimitDecision>;
}

export interface MemoryRateLimiterOptions {
  /** Fixed window length in ms. */
  readonly windowMs: number;
  /** Requests a bucket may make within one window. */
  readonly maxRequests: number;
  /**
   * Buckets kept of each kind (the key's text before its first `:`: `ip`, `principal`, `webhook`);
   * past this the expired ones go first, then the least recently used one still under its limit.
   */
  readonly maxBuckets: number;
}

interface Bucket {
  windowStartMs: number;
  count: number;
}

interface BucketsOfKind {
  /** Most recently used last. */
  readonly buckets: Map<string, Bucket>;
  /** When the expired buckets were last cleared out. */
  sweptAtMs?: number;
}

/** A bucket key's kind: its text before the first `:`. */
const kindOf = (key: string): string => {
  const colon = key.indexOf(':');
  return colon < 0 ? '' : key.slice(0, colon);
};

/**
 * The server's default: a fixed window per bucket, in this process. Each kind of bucket is kept
 * apart and bounded to `maxBuckets`, so a flood of new keys of one kind (requests from many
 * addresses) never pushes out the counts of another (a principal at its limit). A bucket at its
 * limit stays until its window ends while any bucket under its limit can go instead: evicting it
 * would hand its client a fresh window.
 */
export function createMemoryRateLimiter(options: MemoryRateLimiterOptions): ServerRateLimiter {
  const { windowMs, maxRequests, maxBuckets } = options;
  const kinds = new Map<string, BucketsOfKind>();
  const atLimit = (bucket: Bucket, nowMs: number): boolean =>
    bucket.count >= maxRequests && nowMs - bucket.windowStartMs < windowMs;

  /** Frees one place in a full kind. */
  const makeRoom = (kind: BucketsOfKind, nowMs: number): void => {
    const { buckets } = kind;
    // Expired buckets go first: all of them, at most once each half window, so a flood of new keys
    // costs one pass over the buckets per half window rather than one per key.
    if (kind.sweptAtMs === undefined || nowMs - kind.sweptAtMs >= windowMs / 2 || nowMs < kind.sweptAtMs) {
      kind.sweptAtMs = nowMs;
      for (const [key, bucket] of buckets) {
        if (nowMs - bucket.windowStartMs >= windowMs) buckets.delete(key);
      }
      if (buckets.size < maxBuckets) return;
    }
    // Then the least recently used bucket under its limit. One at its limit passed on the way moves
    // to the newest end and is kept; only when every bucket is at its limit does the oldest go.
    for (let passed = 0; passed < buckets.size; passed++) {
      const [key, bucket] = buckets.entries().next().value!;
      buckets.delete(key);
      if (!atLimit(bucket, nowMs)) return;
      buckets.set(key, bucket);
    }
    const oldest = buckets.keys().next().value;
    if (oldest !== undefined) buckets.delete(oldest);
  };

  return {
    hit(key, nowMs) {
      const kindKey = kindOf(key);
      let kind = kinds.get(kindKey);
      if (kind === undefined) {
        kind = { buckets: new Map() };
        kinds.set(kindKey, kind);
      }
      const { buckets } = kind;
      const existing = buckets.get(key);
      if (existing && nowMs - existing.windowStartMs < windowMs) {
        // Most recently used last, a bucket at its limit too: a client still knocking stays counted.
        buckets.delete(key);
        buckets.set(key, existing);
        if (existing.count >= maxRequests) {
          return { allowed: false, retryAfterMs: existing.windowStartMs + windowMs - nowMs };
        }
        existing.count++;
        return { allowed: true };
      }
      if (existing) buckets.delete(key);
      else if (buckets.size >= maxBuckets) makeRoom(kind, nowMs);
      buckets.set(key, { windowStartMs: nowMs, count: 1 });
      return { allowed: true };
    },
  };
}
