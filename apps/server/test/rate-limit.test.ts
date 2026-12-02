import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Kernel } from '@neusym/kernel';
import { createMemoryRateLimiter, createOperatorServer, type ServerRateLimiter } from '../src/index.js';

const allowed = async (limiter: ServerRateLimiter, key: string, nowMs: number): Promise<boolean> =>
  (await limiter.hit(key, nowMs)).allowed;

describe('@neusym/server in-process rate limiter', () => {
  it('keeps each kind of bucket apart: new keys of one kind never push out a blocked bucket of another', async () => {
    const limiter = createMemoryRateLimiter({ windowMs: 60_000, maxRequests: 1, maxBuckets: 2 });
    assert.equal(await allowed(limiter, 'principal:t1:mallory', 0), true);
    assert.equal(await allowed(limiter, 'principal:t1:mallory', 1), false);
    // A flood of webhook buckets (or of addresses) fills only its own kind.
    for (let i = 0; i < 10; i++) await allowed(limiter, `webhook:src-${i}:198.51.100.${i}`, 2 + i);
    for (let i = 0; i < 10; i++) await allowed(limiter, `ip:203.0.113.${i}`, 20 + i);
    assert.equal(await allowed(limiter, 'principal:t1:mallory', 40), false, 'the principal is still at its limit');
  });

  it('keeps a bucket at its limit while one under its limit can go, and stays bounded when all are', async () => {
    const limiter = createMemoryRateLimiter({ windowMs: 60_000, maxRequests: 2, maxBuckets: 3 });
    // The blocked client is the least recently used: it stopped knocking first.
    for (const t of [0, 1, 2]) await allowed(limiter, 'ip:mallory', t);
    assert.equal(await allowed(limiter, 'ip:mallory', 3), false);
    await allowed(limiter, 'ip:alice', 4);
    await allowed(limiter, 'ip:bob', 5);
    // New clients need room: alice and bob go, mallory stays blocked.
    await allowed(limiter, 'ip:carol', 6);
    await allowed(limiter, 'ip:dave', 7);
    assert.equal(await allowed(limiter, 'ip:mallory', 8), false);
    assert.equal(await allowed(limiter, 'ip:alice', 9), true, 'alice was evicted, so she starts a fresh window');

    // Every bucket at its limit: the oldest goes all the same, so memory stays bounded.
    const full = createMemoryRateLimiter({ windowMs: 60_000, maxRequests: 1, maxBuckets: 2 });
    for (const key of ['ip:a', 'ip:b']) {
      await allowed(full, key, 0);
      assert.equal(await allowed(full, key, 1), false);
    }
    assert.equal(await allowed(full, 'ip:c', 2), true);
    assert.equal(await allowed(full, 'ip:b', 3), false, 'b, the newer, is kept');
    assert.equal(await allowed(full, 'ip:a', 4), true, 'a, the oldest, went');
  });

  it('lets expired buckets go before any live one, and a window end frees its bucket', async () => {
    const limiter = createMemoryRateLimiter({ windowMs: 1_000, maxRequests: 1, maxBuckets: 2 });
    await allowed(limiter, 'ip:old', 0);
    await allowed(limiter, 'ip:live', 900);
    assert.equal(await allowed(limiter, 'ip:live', 950), false);
    // At 1_500 ip:old's window is over: it goes, and ip:live (still blocked) stays.
    assert.equal(await allowed(limiter, 'ip:new', 1_500), true);
    assert.equal(await allowed(limiter, 'ip:live', 1_600), false);
    assert.equal(await allowed(limiter, 'ip:live', 1_900), true, 'its window ended');
  });

  it('counts requests to webhook sources nobody configured in one bucket per client', async () => {
    const kernel = { getPort: () => undefined } as unknown as Kernel;
    const srv = createOperatorServer({
      kernel,
      webhooks: { erp: { secret: 's', tenantId: 't1', producerToken: 'p' } },
      rateLimit: { maxRequests: 2 },
    });
    const { url } = await srv.listen(0, '127.0.0.1');
    try {
      const post = async (source: string) => (await fetch(`${url}/webhooks/${source}`, { method: 'POST', body: '{}' })).status;
      // A new made-up source each time is still the same client knocking.
      assert.deepEqual([await post('made-up-1'), await post('made-up-2'), await post('made-up-3')], [404, 404, 429]);
      // A configured source has its own bucket (the intake port is not loaded here: 503).
      assert.equal(await post('erp'), 503);
    } finally {
      await srv.close();
    }
  });
});
