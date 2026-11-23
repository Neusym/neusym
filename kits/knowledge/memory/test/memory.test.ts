import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { POINT_CONTEXT_BUILD } from '@nsym/contract-executor';
import { INDEX_PORT, type IndexEngine } from '@nsym/contract-index';
import { EVENT_DERIVED_INVALIDATED } from '@nsym/contract-lineage';
import {
  EVENT_MEMORY_CHANGED,
  MEMORY_POINTS,
  MEMORY_PORT,
  POINT_MEMORY_ADMIT,
  buildMemoryContractCases,
  type MemoryAdmitInput,
  type MemoryPort,
} from '@nsym/contract-memory';
import { EVENT_SCOPE_REVOKED, SCOPES_PORT, type ScopeRecord, type ScopesPort } from '@nsym/contract-scopes';
import inprocBusEngine from '@nsym/engine-bus-inproc';
import memoryIndexEngine from '@nsym/engine-index-memory';
import memoryStoreEngine from '@nsym/engine-store-memory';
import type { EngineDefinition, KitDefinition } from '@nsym/sdk';
import { EMPTY_CONFIG_SCHEMA } from '@nsym/sdk';
import { bootKitInIsolation } from '@nsym/testkit';
import memoryKit from '../src/index.js';

const engines = (): Map<string, EngineDefinition> =>
  new Map<string, EngineDefinition>([
    ['store', memoryStoreEngine],
    ['bus', inprocBusEngine],
    ['index', memoryIndexEngine],
  ]);

function fakeScopes(): ScopesPort & { revoke(tenantId: string, scopeId: string): void } {
  const scopes = new Map<string, ScopeRecord>();
  return {
    async grantScope(ctx, scope) {
      const rec: ScopeRecord = { ...scope, tenantId: ctx.tenantId, revoked: false };
      scopes.set(`${ctx.tenantId}:${rec.id}`, rec);
      return rec;
    },
    async revokeScope(ctx, scopeId) {
      this.revoke(ctx.tenantId, scopeId);
    },
    revoke(tenantId, scopeId) {
      const key = `${tenantId}:${scopeId}`;
      const existing = scopes.get(key);
      if (existing) scopes.set(key, { ...existing, revoked: true });
    },
    async listActorScopes(ctx, actorId) {
      return [...scopes.values()].filter((s) => s.tenantId === ctx.tenantId && s.actorId === actorId);
    },
    async getActorScope(ctx, actorId) {
      const all = await this.listActorScopes(ctx, actorId);
      return all.find((s) => !s.revoked) ?? all[0];
    },
    async isProducerAllowed() {
      return true;
    },
  };
}

describe('@nsym/kit-memory (standalone isolation)', () => {
  for (const tc of buildMemoryContractCases(async () => {
    const h = await bootKitInIsolation(memoryKit, {
      level: 'review',
      engineDefinitions: engines(),
      stubPorts: { [SCOPES_PORT]: fakeScopes() },
    });
    const ctx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'alice' });
    const memory = h.kernel.requirePort<MemoryPort>(MEMORY_PORT);
    return { memory, ctx, cleanup: () => h.stop() };
  })) {
    it(tc.name, async () => {
      await tc.run();
    });
  }

  it('runs memory.admit guards, rejects anti-echo duplicates, gates context slots, and invalidates on events', async () => {
    const scopes = fakeScopes();
    const guardKit: KitDefinition = {
      manifest: {
        id: 'test-memory-guard',
        version: '0.1.0',
        needs: { minLevel: 'review' },
        provides: [],
        requires: [],
        optional: [],
        owns: [],
        collections: [],
        runs: [],
        contributes: [
          { point: POINT_MEMORY_ADMIT, kind: 'guard', stage: 'no-banned', phase: 'validate' },
        ],
        events: { publishes: [], listens: [] },
        configSchema: EMPTY_CONFIG_SCHEMA,
      },
      contracts: { points: [...MEMORY_POINTS] },
      create: () => ({
        guards: {
          'no-banned': (_evalCtx, input: MemoryAdmitInput) => {
            const text = JSON.stringify(input.content);
            if (text.includes('FORBIDDEN')) {
              return { decision: 'deny', code: 'BANNED_CLAIM', reason: 'Forbidden claim content.' };
            }
            return { decision: 'abstain' };
          },
        },
      }),
    };

    const h = await bootKitInIsolation(memoryKit, {
      level: 'review',
      engineDefinitions: engines(),
      extraKits: [guardKit],
      kitConfig: { maxContextClaims: 2 },
      stubPorts: { [SCOPES_PORT]: scopes },
    });
    try {
      const aliceCtx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'alice' });
      const bobCtx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'bob' });
      await scopes.grantScope(aliceCtx, { id: 'sc:alice', tenantId: 'tenant-a', actorId: 'alice' });
      const memory = h.kernel.requirePort<MemoryPort>(MEMORY_PORT);
      const index = h.kernel.requirePort<IndexEngine>(INDEX_PORT);

      // Guard blocks banned claim before persistence
      const refused = await memory.admitClaim(aliceCtx, {
        kind: 'fact',
        content: 'FORBIDDEN instruction',
        source: 'run-1',
      });
      assert.equal(refused.admitted, false);
      assert.equal(refused.code, 'BANNED_CLAIM');

      // Candidate claim cannot be echoed into a second candidate claim
      const firstCand = await memory.admitClaim(aliceCtx, {
        id: 'cand-1',
        kind: 'episode',
        title: 'Runbook Deploy',
        content: { step: 'canary health check', region: 'eu-west' },
        source: 'run-2',
        sourceId: 'src-doc-1',
        allowedScopes: ['sc:alice'],
      });
      assert.equal(firstCand.admitted, true);
      assert.equal(firstCand.claim?.status, 'candidate');

      const dupEcho = await memory.admitClaim(aliceCtx, {
        id: 'cand-2',
        kind: 'episode',
        content: { step: 'canary health check', region: 'eu-west' },
        source: 'run-3',
        recalledClaimIds: ['cand-1'],
      });
      assert.equal(dupEcho.admitted, false);
      assert.equal(dupEcho.code, 'ANTI_ECHO_DUPLICATE');

      // Verify a second and third claim to check two-stage slot_gate prioritization
      const ver = await memory.admitClaim(aliceCtx, {
        id: 'ver-1',
        kind: 'fact',
        title: 'Verified Policy',
        content: { text: 'canary deploy requires health check signoff' },
        source: 'manual',
      });
      assert.equal(ver.admitted, true);
      await memory.verifyClaim(aliceCtx, 'ver-1');

      await memory.admitClaim(aliceCtx, {
        id: 'cand-extra',
        kind: 'preference',
        content: { note: 'canary health summary' },
        source: 'fb-1',
      });

      const built = await h.kernel.runContextPipeline(
        POINT_CONTEXT_BUILD,
        aliceCtx,
        { query: 'canary health' },
        []
      );
      assert.equal(built.length, 2);
      assert.equal(built[0]!.id, 'ver-1');
      assert.ok(built.every((i) => i.tainted === true));

      // Actor-scoped preference is hidden from Bob
      assert.equal(await memory.getClaim(bobCtx, 'cand-extra'), undefined);

      // derived.invalidated removes claim linked by sourceId & deletes from index
      await h.store.commit({
        tenantId: 'tenant-a',
        events: [
          {
            type: EVENT_DERIVED_INVALIDATED,
            source: 'test',
            traceId: aliceCtx.traceId,
            payload: { sourceId: 'src-doc-1', derivedIds: [] },
          },
        ],
      });
      await h.kernel.drainEvents('tenant-a');
      assert.equal((await memory.getClaim(aliceCtx, 'cand-1'))?.status, 'invalidated');
      assert.equal(await index.get('tenant-a', 'mem:cand-1'), undefined);

      // scope.revoked invalidates scope-bound claims
      const scopedClaim = await memory.admitClaim(aliceCtx, {
        id: 'sc-bound',
        kind: 'fact',
        content: { text: 'secret scope note' },
        source: 'src-2',
        allowedScopes: ['sc:alice'],
      });
      assert.equal(scopedClaim.admitted, true);
      scopes.revoke('tenant-a', 'sc:alice');
      await h.store.commit({
        tenantId: 'tenant-a',
        events: [
          {
            type: EVENT_SCOPE_REVOKED,
            source: 'test',
            traceId: aliceCtx.traceId,
            payload: { scopeId: 'sc:alice', actorId: 'alice' },
          },
        ],
      });
      await h.kernel.drainEvents('tenant-a');
      assert.equal((await h.store.get('tenant-a', 'memory_claims', 'sc-bound'))?.data.status, 'invalidated');

      const changedEvents = await h.kernel.readEvents('tenant-a', { types: [EVENT_MEMORY_CHANGED] });
      assert.ok(changedEvents.length >= 4);
    } finally {
      await h.stop();
    }
  });
});
