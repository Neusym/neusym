/** A rate limiter's answer for one request: go on, or wait this long before trying again. */
export type RateLimitDecision = { readonly allowed: true } | { readonly allowed: false; readonly retryAfterMs: number };

/**
 * Counts requests per bucket key (`ip:<address>`, `principal:<tenant>:<actor>`,
 * `webhook:<source>:<address>`). The server asks once per request and bucket. The default keeps its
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
  /** Buckets kept; past this the expired ones go first, then the least recently used. */
  readonly maxBuckets: number;
}

/** The server's default: a fixed window per bucket, in this process, bounded to `maxBuckets` buckets. */
export function createMemoryRateLimiter(options: MemoryRateLimiterOptions): ServerRateLimiter {
  const { windowMs, maxRequests, maxBuckets } = options;
  const buckets = new Map<string, { windowStartMs: number; count: number }>();
  return {
    hit(key, nowMs) {
      const existing = buckets.get(key);
      if (existing && nowMs - existing.windowStartMs < windowMs) {
        if (existing.count >= maxRequests) {
          return { allowed: false, retryAfterMs: existing.windowStartMs + windowMs - nowMs };
        }
        existing.count++;
        // Most recently used last.
        buckets.delete(key);
        buckets.set(key, existing);
        return { allowed: true };
      }
      if (existing) buckets.delete(key);
      if (buckets.size >= maxBuckets) {
        for (const [k, v] of buckets) {
          if (nowMs - v.windowStartMs >= windowMs) buckets.delete(k);
          if (buckets.size < maxBuckets) break;
        }
        if (buckets.size >= maxBuckets) {
          const oldest = buckets.keys().next().value;
          if (oldest !== undefined) buckets.delete(oldest);
        }
      }
      buckets.set(key, { windowStartMs: nowMs, count: 1 });
      return { allowed: true };
    },
  };
}
