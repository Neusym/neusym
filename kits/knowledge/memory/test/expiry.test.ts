import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { POINT_CONTEXT_BUILD } from '@neusym/contract-executor';
import { SEARCH_INDEX_PORT, type SearchIndexDriver } from '@neusym/contract-search-index';
import { EVENT_MEMORY_CHANGED, MEMORY_PORT, memoryIndexDocId, type MemoryPort } from '@neusym/contract-memory';
import { SCOPES_PORT, type ScopesPort } from '@neusym/contract-scopes';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memorySearchIndexDriver from '@neusym/driver-search-index-memory';
import memoryStoreDriver from '@neusym/driver-store-memory';
import type { DriverDefinition } from '@neusym/sdk';
import { bootKitInIsolation } from '@neusym/testkit';
import memoryKit from '../src/index.js';

const noScopes = {
  async listActorScopes() {
    return [];
  },
  async getActorScope() {
    return undefined;
  },
  async isProducerAllowed() {
    return true;
  },
} as unknown as ScopesPort;

const boot = (kitConfig: Record<string, unknown>) =>
  bootKitInIsolation(memoryKit, {
    level: 'review',
    driverDefinitions: new Map<string, DriverDefinition>([
      ['store', memoryStoreDriver],
      ['bus', inprocBusDriver],
      ['search-index', memorySearchIndexDriver],
    ]),
    kitConfig,
    stubPorts: { [SCOPES_PORT]: noScopes },
  });

const DAY = 86_400_000;

describe('@neusym/kit-memory queryClaims filters', () => {
  it('finds the matches of a status or kind filter however many better-ranked hits it filters out', async () => {
    const h = await boot({ sweepIntervalMs: 0 });
    try {
      const memory = h.kernel.requirePort<MemoryPort>(MEMORY_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1' });
      // Thirty short candidates outrank the one verified claim, whose text is long.
      for (let i = 0; i < 30; i++) {
        await memory.admitClaim(ctx, { id: `cand-${String(i).padStart(2, '0')}`, kind: 'fact', content: 'alpha rollout', source: `doc-${i}` });
      }
      await memory.admitClaim(ctx, {
        id: 'verified-1',
        kind: 'fact',
        content: 'alpha rollout notes with a long tail of other words about staging, canaries, dashboards and pagers',
        source: 'doc-v',
      });
      await memory.verifyClaim(ctx, 'verified-1');
      await memory.admitClaim(ctx, {
        id: 'episode-1',
        kind: 'episode',
        content: 'alpha rollout paged the on-call twice during the long night shift with many other details',
        source: 'run:r9',
      });

      assert.deepEqual((await memory.queryClaims(ctx, { query: 'alpha rollout', statuses: ['verified'], limit: 1 })).map((c) => c.id), [
        'verified-1',
      ]);
      assert.deepEqual((await memory.queryClaims(ctx, { query: 'alpha rollout', kinds: ['episode'], limit: 5 })).map((c) => c.id), [
        'episode-1',
      ]);
      // Without a query, the filters page through the tenant the same way, in id order.
      assert.deepEqual((await memory.queryClaims(ctx, { statuses: ['verified'], limit: 1 })).map((c) => c.id), ['verified-1']);
      assert.deepEqual((await memory.queryClaims(ctx, { kinds: ['episode'] })).map((c) => c.id), ['episode-1']);
      assert.deepEqual(
        (await memory.queryClaims(ctx, { limit: 3 })).map((c) => c.id),
        ['cand-00', 'cand-01', 'cand-02']
      );
      assert.equal((await memory.queryClaims(ctx, { query: 'alpha rollout', limit: 100 })).length, 32);
    } finally {
      await h.stop();
    }
  });
});

describe('@neusym/kit-memory expiry and decay without a host sweep', () => {
  it('hides an expired candidate at once and sweeps it out of search-index@1 within sweepIntervalMs', async () => {
    const h = await boot({ sweepIntervalMs: 60_000 });
    try {
      const memory = h.kernel.requirePort<MemoryPort>(MEMORY_PORT);
      const index = h.kernel.requirePort<SearchIndexDriver>(SEARCH_INDEX_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1' });
      await memory.admitClaim(ctx, {
        id: 'maint',
        kind: 'episode',
        content: { note: 'maintenance window open' },
        source: 'run:r1',
        expiresAtMs: ctx.nowMs() + 5_000,
      });
      await memory.admitClaim(ctx, { id: 'keep', kind: 'fact', content: { note: 'maintenance runbook lives in ops' }, source: 'doc-1' });

      h.clock.advance(10_000);
      // Expired: no longer returned, by query or listing, though no sweep has run yet.
      assert.deepEqual((await memory.queryClaims(ctx)).map((c) => c.id), ['keep']);
      assert.deepEqual((await memory.queryClaims(ctx, { query: 'maintenance window' })).map((c) => c.id), ['keep']);
      assert.equal((await memory.getClaim(ctx, 'maint'))?.status, 'candidate');

      // Once the interval has passed, the next call sweeps the tenant: the claim is invalidated and
      // leaves search-index@1, where other kits search it directly.
      h.clock.advance(60_000);
      await memory.queryClaims(ctx);
      const swept = await memory.getClaim(ctx, 'maint');
      assert.equal(swept?.status, 'invalidated');
      assert.equal(swept?.invalidationReason, 'ttl_decayed');
      assert.equal(await index.get('t1', memoryIndexDocId('maint')), undefined);
      const changed = (await h.store.readEvents({ tenantId: 't1', types: [EVENT_MEMORY_CHANGED] })).map(
        (e) => e.payload as { claimId: string; action: string }
      );
      assert.ok(changed.some((p) => p.claimId === 'maint' && p.action === 'invalidated'));
      assert.equal((await memory.getClaim(ctx, 'keep'))?.status, 'candidate');
    } finally {
      await h.stop();
    }
  });

  it('leaves out candidates decayed below minDecayConfidence, in queries and in context', async () => {
    const h = await boot({ decayHalfLifeDays: 10, minDecayConfidence: 0.25, sweepIntervalMs: 0 });
    try {
      const memory = h.kernel.requirePort<MemoryPort>(MEMORY_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1' });
      await memory.admitClaim(ctx, { id: 'weak', kind: 'fact', content: { note: 'cache ttl is ten minutes' }, source: 'doc-1', confidence: 0.4 });
      await memory.admitClaim(ctx, { id: 'strong', kind: 'fact', content: { note: 'cache ttl is ten minutes' }, source: 'doc-2', confidence: 1 });
      h.clock.advance(15 * DAY); // 0.4 * 0.5^1.5 = 0.14 <= 0.25; 1 * 0.5^1.5 = 0.35 stays.

      assert.deepEqual((await memory.queryClaims(ctx)).map((c) => c.id), ['strong']);
      const built = await h.kernel.runContextPipeline(POINT_CONTEXT_BUILD, ctx, { query: 'cache ttl' }, []);
      assert.deepEqual(built.map((i) => i.id), ['strong']);
      // sweepIntervalMs 0: nothing is swept on its own; a host sweep still drops it.
      assert.equal((await memory.getClaim(ctx, 'weak'))?.status, 'candidate');
      assert.deepEqual((await memory.decaySweep!(ctx)).invalidatedClaimIds, ['weak']);
    } finally {
      await h.stop();
    }
  });

  it('never sweeps from a shadow context', async () => {
    const h = await boot({ sweepIntervalMs: 1 });
    try {
      const memory = h.kernel.requirePort<MemoryPort>(MEMORY_PORT);
      const live = h.kernel.createContext({ tenantId: 't1' });
      const shadow = h.kernel.createContext({ tenantId: 't1', mode: 'shadow' });
      await memory.admitClaim(live, { id: 'maint', kind: 'episode', content: 'window', source: 'run:r1', expiresAtMs: live.nowMs() + 5 });
      h.clock.advance(1_000);
      assert.deepEqual(await memory.queryClaims(shadow), []);
      assert.equal((await memory.getClaim(live, 'maint'))?.status, 'candidate');
      await memory.queryClaims(live);
      assert.equal((await memory.getClaim(live, 'maint'))?.status, 'invalidated');
    } finally {
      await h.stop();
    }
  });
});
