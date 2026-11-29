import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { POINT_CONTEXT_BUILD } from '@nsym/contract-executor';
import { INDEX_PORT, type IndexEngine } from '@nsym/contract-index';
import { EVENT_MEMORY_CHANGED, MEMORY_PORT, memoryIndexDocId, type MemoryPort } from '@nsym/contract-memory';
import { SCOPES_PORT, type ScopesPort } from '@nsym/contract-scopes';
import inprocBusEngine from '@nsym/engine-bus-inproc';
import memoryIndexEngine from '@nsym/engine-index-memory';
import memoryStoreEngine from '@nsym/engine-store-memory';
import type { EngineDefinition } from '@nsym/sdk';
import { bootKitInIsolation } from '@nsym/testkit';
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
    engineDefinitions: new Map<string, EngineDefinition>([
      ['store', memoryStoreEngine],
      ['bus', inprocBusEngine],
      ['index', memoryIndexEngine],
    ]),
    kitConfig,
    stubPorts: { [SCOPES_PORT]: noScopes },
  });

const DAY = 86_400_000;

describe('@nsym/kit-memory expiry and decay without a host sweep', () => {
  it('hides an expired candidate at once and sweeps it out of index@1 within sweepIntervalMs', async () => {
    const h = await boot({ sweepIntervalMs: 60_000 });
    try {
      const memory = h.kernel.requirePort<MemoryPort>(MEMORY_PORT);
      const index = h.kernel.requirePort<IndexEngine>(INDEX_PORT);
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
      // leaves index@1, where other kits search it directly.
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
