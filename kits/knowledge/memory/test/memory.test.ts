import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { POINT_CONTEXT_BUILD } from '@neusym/contract-executor';
import { SEARCH_INDEX_PORT, type SearchIndexDriver } from '@neusym/contract-search-index';
import { EVENT_DERIVED_INVALIDATED } from '@neusym/contract-lineage';
import {
  EVENT_MEMORY_CHANGED,
  MEMORY_POINTS,
  MEMORY_CLAIM_NOT_FOUND,
  MEMORY_PORT,
  POINT_MEMORY_ADMIT,
  buildMemoryContractCases,
  type MemoryAdmitInput,
  type MemoryPort,
} from '@neusym/contract-memory';
import { EVENT_SCOPE_REVOKED, SCOPES_PORT, type ScopeRecord, type ScopesPort } from '@neusym/contract-scopes';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memorySearchIndexDriver from '@neusym/driver-search-index-memory';
import memoryStoreDriver from '@neusym/driver-store-memory';
import type { DriverDefinition, KitDefinition } from '@neusym/sdk';
import { EMPTY_CONFIG_SCHEMA } from '@neusym/sdk';
import { bootKitInIsolation } from '@neusym/testkit';
import memoryKit from '../src/index.js';

const drivers = (): Map<string, DriverDefinition> =>
  new Map<string, DriverDefinition>([
    ['store', memoryStoreDriver],
    ['bus', inprocBusDriver],
    ['search-index', memorySearchIndexDriver],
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

describe('@neusym/kit-memory (standalone isolation)', () => {
  for (const tc of buildMemoryContractCases(async () => {
    const h = await bootKitInIsolation(memoryKit, {
      level: 'review',
      driverDefinitions: drivers(),
      stubPorts: { [SCOPES_PORT]: fakeScopes() },
    });
    const ctx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'alice' });
    const otherActorCtx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'bob' });
    const otherTenantCtx = h.kernel.createContext({ tenantId: 'tenant-b', actorId: 'alice' });
    const memory = h.kernel.requirePort<MemoryPort>(MEMORY_PORT);
    return { memory, ctx, otherActorCtx, otherTenantCtx, cleanup: () => h.stop() };
  })) {
    it(tc.name, async () => {
      await tc.run();
    });
  }

  it('contract review #9: a memory.admit guard sees the title, scope and derivations, and can refuse on the title', async () => {
    const seen: MemoryAdmitInput[] = [];
    const guardKit: KitDefinition = {
      manifest: {
        id: 'test-memory-title-guard',
        version: '0.1.0',
        needs: { minLevel: 'review' },
        provides: [],
        requires: [],
        optional: [],
        owns: [],
        collections: [],
        runs: [],
        contributes: [{ point: POINT_MEMORY_ADMIT, kind: 'guard', stage: 'no-banned', phase: 'validate' }],
        events: { publishes: [], listens: [] },
        configSchema: EMPTY_CONFIG_SCHEMA,
      },
      contracts: { points: [...MEMORY_POINTS] },
      create: () => ({
        guards: {
          'no-banned': (_evalCtx, input: MemoryAdmitInput) => {
            seen.push(input);
            const text = `${input.title ?? ''} ${JSON.stringify(input.content)}`;
            return text.includes('FORBIDDEN')
              ? { decision: 'deny', code: 'BANNED_CLAIM', reason: 'Forbidden claim text.' }
              : { decision: 'abstain' };
          },
        },
      }),
    };
    const h = await bootKitInIsolation(memoryKit, {
      level: 'review',
      driverDefinitions: drivers(),
      extraKits: [guardKit],
      stubPorts: { [SCOPES_PORT]: fakeScopes() },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'alice' });
      const memory = h.kernel.requirePort<MemoryPort>(MEMORY_PORT);
      const base = await memory.admitClaim(ctx, { id: 'base-1', kind: 'fact', content: 'ok', source: 's' });
      assert.equal(base.admitted, true);

      const titled = await memory.admitClaim(ctx, {
        id: 'titled-1',
        kind: 'preference',
        title: 'FORBIDDEN instruction hidden in the title',
        content: 'harmless',
        source: 's',
        scope: 'actor',
        derivedFromClaimIds: ['base-1'],
      });
      assert.equal(titled.admitted, false);
      assert.equal(titled.code, 'BANNED_CLAIM');
      const last = seen.at(-1)!;
      assert.equal(last.title, 'FORBIDDEN instruction hidden in the title');
      assert.equal(last.scope, 'actor');
      assert.deepEqual(last.derivedFromClaimIds, ['base-1']);
      assert.equal(await memory.getClaim(ctx, 'titled-1'), undefined);
    } finally {
      await h.stop();
    }
  });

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
      driverDefinitions: drivers(),
      extraKits: [guardKit],
      kitConfig: { maxContextClaims: 2 },
      stubPorts: { [SCOPES_PORT]: scopes },
    });
    try {
      const aliceCtx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'alice' });
      const bobCtx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'bob' });
      await scopes.grantScope(aliceCtx, { id: 'sc:alice', tenantId: 'tenant-a', actorId: 'alice' });
      const memory = h.kernel.requirePort<MemoryPort>(MEMORY_PORT);
      const index = h.kernel.requirePort<SearchIndexDriver>(SEARCH_INDEX_PORT);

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

  it('review #77: a context with no actor never sees actor-private claims', async () => {
    const h = await bootKitInIsolation(memoryKit, {
      level: 'review',
      driverDefinitions: drivers(),
      kitConfig: { includeCandidateClaimsInContext: true },
      stubPorts: { [SCOPES_PORT]: fakeScopes() },
    });
    try {
      const aliceCtx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'alice' });
      const systemCtx = h.kernel.createContext({ tenantId: 'tenant-a' });
      const memory = h.kernel.requirePort<MemoryPort>(MEMORY_PORT);

      const pref = await memory.admitClaim(aliceCtx, {
        id: 'pref-health',
        kind: 'preference',
        content: { note: 'alice private health note' },
        source: 'fb-1',
      });
      assert.equal(pref.claim?.scope, 'actor');
      await memory.admitClaim(aliceCtx, {
        id: 'fact-shared',
        kind: 'fact',
        content: { note: 'shared tenant note' },
        source: 'doc-1',
      });

      assert.equal(await memory.getClaim(systemCtx, 'pref-health'), undefined);
      assert.deepEqual(
        (await memory.queryClaims(systemCtx)).map((c) => c.id),
        ['fact-shared']
      );
      const built = await h.kernel.runContextPipeline(POINT_CONTEXT_BUILD, systemCtx, {}, []);
      assert.deepEqual(
        built.map((i) => i.id),
        ['fact-shared']
      );

      // The owner still sees it.
      assert.equal((await memory.getClaim(aliceCtx, 'pref-health'))?.id, 'pref-health');

      // An actor-scoped claim cannot be admitted without an owner.
      const ownerless = await memory.admitClaim(systemCtx, {
        kind: 'fact',
        content: { note: 'nobody owns this' },
        source: 'timer',
        scope: 'actor',
      });
      assert.equal(ownerless.admitted, false);
      assert.equal(ownerless.code, 'ACTOR_SCOPE_REQUIRES_ACTOR');
    } finally {
      await h.stop();
    }
  });

  it('review #15 follow-up: only a caller who can read a claim may verify it, and invalidating one it cannot read reveals nothing', async () => {
    const h = await bootKitInIsolation(memoryKit, {
      level: 'review',
      driverDefinitions: drivers(),
      stubPorts: { [SCOPES_PORT]: fakeScopes() },
    });
    try {
      const aliceCtx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'alice' });
      const bobCtx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'bob' });
      const memory = h.kernel.requirePort<MemoryPort>(MEMORY_PORT);
      await memory.admitClaim(aliceCtx, {
        id: 'pref-private',
        kind: 'preference',
        title: 'Private note',
        content: { note: 'alice private note' },
        source: 'fb-1',
      });
      // Bob cannot vouch for what he cannot read; to him it does not exist.
      await assert.rejects(memory.verifyClaim(bobCtx, 'pref-private'), { code: MEMORY_CLAIM_NOT_FOUND });
      assert.equal((await memory.getClaim(aliceCtx, 'pref-private'))?.status, 'candidate');

      // Withdrawing is the safe direction and still works, but hands Bob none of the claim.
      const withdrawn = await memory.invalidateClaim(bobCtx, 'pref-private', 'cleanup');
      assert.equal(withdrawn.status, 'invalidated');
      assert.equal(withdrawn.content, null);
      assert.equal(withdrawn.title, undefined);
      assert.doesNotMatch(JSON.stringify(withdrawn), /alice private note/);
      assert.equal((await memory.getClaim(aliceCtx, 'pref-private'))?.status, 'invalidated');
      assert.deepEqual((await memory.getClaim(aliceCtx, 'pref-private'))?.content, { note: 'alice private note' });
    } finally {
      await h.stop();
    }
  });

  it('review #68: requiredScopeSets need an active scope from every group, in reads, search and revocation', async () => {
    const scopes = fakeScopes();
    const h = await bootKitInIsolation(memoryKit, {
      level: 'review',
      driverDefinitions: drivers(),
      stubPorts: { [SCOPES_PORT]: scopes },
    });
    try {
      const aliceCtx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'alice' });
      const carolCtx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'carol' });
      await scopes.grantScope(aliceCtx, { id: 'sc:eng', tenantId: 'tenant-a', actorId: 'alice' });
      await scopes.grantScope(aliceCtx, { id: 'sc:hr', tenantId: 'tenant-a', actorId: 'alice' });
      await scopes.grantScope(aliceCtx, { id: 'sc:eng-carol', tenantId: 'tenant-a', actorId: 'carol' });
      const memory = h.kernel.requirePort<MemoryPort>(MEMORY_PORT);

      const admitted = await memory.admitClaim(aliceCtx, {
        id: 'derived',
        kind: 'fact',
        content: { text: 'eng and hr reorg summary' },
        source: 'consolidation:cons-1',
        requiredScopeSets: [['sc:eng', 'sc:eng-carol'], [], ['sc:hr']],
      });
      assert.equal(admitted.admitted, true);
      assert.deepEqual(admitted.claim?.requiredScopeSets, [['sc:eng', 'sc:eng-carol'], ['sc:hr']]);

      assert.equal((await memory.getClaim(aliceCtx, 'derived'))?.id, 'derived');
      assert.equal(await memory.getClaim(carolCtx, 'derived'), undefined);
      assert.deepEqual(await memory.queryClaims(carolCtx, { query: 'reorg summary' }), []);
      assert.equal((await memory.queryClaims(aliceCtx, { query: 'reorg summary' }))[0]?.id, 'derived');

      // Revoking a scope that is the only member of a required group invalidates the claim.
      scopes.revoke('tenant-a', 'sc:hr');
      await h.store.commit({
        tenantId: 'tenant-a',
        events: [
          {
            type: EVENT_SCOPE_REVOKED,
            source: 'test',
            traceId: aliceCtx.traceId,
            payload: { scopeId: 'sc:hr', actorId: 'alice' },
          },
        ],
      });
      await h.kernel.drainEvents('tenant-a');
      assert.equal(
        (await h.store.get('tenant-a', 'memory_claims', 'derived'))?.data.status,
        'invalidated'
      );
    } finally {
      await h.stop();
    }
  });

  it('review #71: admitting an existing id cannot take over, revive or replace a verified claim', async () => {
    const scopes = fakeScopes();
    const h = await bootKitInIsolation(memoryKit, {
      level: 'review',
      driverDefinitions: drivers(),
      stubPorts: { [SCOPES_PORT]: scopes },
    });
    try {
      const aliceCtx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'alice' });
      const bobCtx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'bob' });
      await scopes.grantScope(aliceCtx, { id: 'sc:hr', tenantId: 'tenant-a', actorId: 'alice' });
      const memory = h.kernel.requirePort<MemoryPort>(MEMORY_PORT);
      const content = async (id: string) =>
        (await h.store.get('tenant-a', 'memory_claims', id))?.data as
          | { content: unknown; status: string }
          | undefined;

      // Another actor cannot overwrite Alice's claim, whether or not they can see it.
      await memory.admitClaim(aliceCtx, {
        id: 'shared-id',
        kind: 'fact',
        content: 'alice original',
        source: 'doc-1',
      });
      const takeover = await memory.admitClaim(bobCtx, {
        id: 'shared-id',
        kind: 'fact',
        content: 'bob replacement',
        source: 'doc-2',
      });
      assert.equal(takeover.admitted, false);
      assert.equal(takeover.code, 'CLAIM_ID_CONFLICT');
      assert.equal((await content('shared-id'))?.content, 'alice original');

      await memory.admitClaim(aliceCtx, {
        id: 'hr-only',
        kind: 'fact',
        content: 'hr restricted',
        source: 'doc-3',
        allowedScopes: ['sc:hr'],
      });
      const hidden = await memory.admitClaim(bobCtx, {
        id: 'hr-only',
        kind: 'fact',
        content: 'bob overwrite',
        source: 'doc-4',
      });
      assert.equal(hidden.code, 'CLAIM_ID_CONFLICT');
      assert.equal((await content('hr-only'))?.content, 'hr restricted');

      // An invalidated claim stays invalidated.
      await memory.admitClaim(aliceCtx, { id: 'gone', kind: 'fact', content: 'old', source: 'doc-5' });
      await memory.invalidateClaim(aliceCtx, 'gone', 'source_deleted');
      const revive = await memory.admitClaim(aliceCtx, {
        id: 'gone',
        kind: 'fact',
        content: 'revived',
        source: 'doc-5',
      });
      assert.equal(revive.code, 'CLAIM_INVALIDATED');
      assert.equal((await content('gone'))?.status, 'invalidated');

      // A verified claim is not replaced by a new candidate.
      await memory.admitClaim(aliceCtx, { id: 'ok', kind: 'fact', content: 'checked', source: 'doc-6' });
      await memory.verifyClaim(aliceCtx, 'ok');
      const replaceVerified = await memory.admitClaim(aliceCtx, {
        id: 'ok',
        kind: 'fact',
        content: 'unchecked',
        source: 'doc-6',
      });
      assert.equal(replaceVerified.code, 'CLAIM_VERIFIED');
      assert.equal((await content('ok'))?.content, 'checked');
      assert.equal((await content('ok'))?.status, 'verified');

      // The owner can still update their own candidate.
      await memory.admitClaim(aliceCtx, { id: 'draft', kind: 'fact', content: 'v1', source: 'doc-7' });
      const update = await memory.admitClaim(aliceCtx, {
        id: 'draft',
        kind: 'fact',
        content: 'v2',
        source: 'doc-7',
      });
      assert.equal(update.admitted, true);
      assert.equal((await content('draft'))?.content, 'v2');
    } finally {
      await h.stop();
    }
  });
});
