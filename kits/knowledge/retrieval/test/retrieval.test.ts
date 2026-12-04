import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { POINT_CONTEXT_BUILD } from '@neusym/contract-executor';
import { SEARCH_INDEX_PORT, isDocumentVisibleToScope, type SearchIndexDriver, type SearchIndexKitPort } from '@neusym/contract-search-index';
import { EVENT_SOURCE_CHANGED } from '@neusym/contract-ingestion';
import { EVENT_DERIVED_INVALIDATED } from '@neusym/contract-lineage';
import { EVENT_MEMORY_CHANGED, memoryIndexDocId } from '@neusym/contract-memory';
import {
  POINT_RETRIEVAL_SEARCH,
  RETRIEVAL_POINTS,
  RETRIEVAL_PORT,
  buildRetrievalContractCases,
  type RetrievalContractDocument,
  type RetrievalContractFixture,
  type RetrievalPort,
  type RetrievalSearchInput,
} from '@neusym/contract-retrieval';
import { EVENT_SCOPE_REVOKED, SCOPES_PORT, type ScopeRecord, type ScopesPort } from '@neusym/contract-scopes';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memorySearchIndexDriver from '@neusym/driver-search-index-memory';
import memoryStoreDriver from '@neusym/driver-store-memory';
import { tokenizeSearchIndexText } from '@neusym/lib-search-bm25';
import type { CommitRequest, DriverDefinition, KitDefinition, QueryByIndex, StoreSlot, WriteOp } from '@neusym/sdk';
import { EMPTY_CONFIG_SCHEMA, StoreError } from '@neusym/sdk';
import { FakeClock, bootKitInIsolation } from '@neusym/testkit';
import retrievalKit from '../src/index.js';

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

/** `afterSearch` runs once the retriever has read its hits, before it returns them. */
function collectorKit(opts: { afterSearch?: () => Promise<void> } = {}): KitDefinition {
  return {
    manifest: {
      id: 'stub-keyword-retriever',
      version: '0.1.0',
      needs: { minLevel: 'review' },
      provides: [],
      requires: ['scopes@1', 'search-index@1'],
      optional: [],
      owns: [],
      collections: [],
      runs: [],
      contributes: [
        { point: POINT_RETRIEVAL_SEARCH, kind: 'collect', stage: 'kw', phase: 'retrieve' },
      ],
      events: { publishes: [], listens: [] },
      configSchema: EMPTY_CONFIG_SCHEMA,
    },
    contracts: { points: [...RETRIEVAL_POINTS] },
    create: (handles) => ({
      collectors: {
        kw: async (ctx, input: RetrievalSearchInput) => {
          const index = handles.requirePort<SearchIndexKitPort>(SEARCH_INDEX_PORT);
          const scopes = handles.requirePort<ScopesPort>(SCOPES_PORT);
          const actorScopes = ctx.actorId ? await scopes.listActorScopes(ctx, ctx.actorId) : [];
          const activeScopeIds = actorScopes.filter((s) => !s.revoked).map((s) => s.id);
          const hits = await index.search(ctx, {
            tenantId: ctx.tenantId,
            query: input.query,
            limit: input.limit,
            scope: ctx.actorId
              ? {
                  actorId: ctx.actorId,
                  activeScopeIds,
                  revoked: actorScopes.length > 0 && activeScopeIds.length === 0,
                }
              : undefined,
          });
          await opts.afterSearch?.();
          return hits.map((h) => ({
            id: h.id,
            source: 'kw',
            tenantId: h.tenantId,
            kind: h.kind,
            content: h.text,
            tainted: true,
            meta: {
              score: h.score,
              ...(h.sourceId ? { sourceId: h.sourceId } : {}),
              ...(h.allowedScopes ? { allowedScopes: h.allowedScopes } : {}),
              ...(h.metadata ? { metadata: h.metadata } : {}),
            },
          }));
        },
      },
    }),
  };
}

/**
 * A retriever ranked the way an embedding retriever is: every document the caller may see comes
 * back, scored by word overlap plus a floor, so unrelated documents rank low instead of missing.
 * The contract suite must hold for it as it does for the keyword retriever.
 */
function denseCollectorKit(docsByTenant: Map<string, RetrievalContractDocument[]>): KitDefinition {
  const similarity = (query: string, text: string): number => {
    const q = new Set(tokenizeSearchIndexText(query));
    const t = new Set(tokenizeSearchIndexText(text));
    const shared = [...q].filter((w) => t.has(w)).length;
    return 0.01 + shared / Math.max(1, new Set([...q, ...t]).size);
  };
  return {
    manifest: {
      id: 'stub-dense-retriever',
      version: '0.1.0',
      needs: { minLevel: 'review' },
      provides: [],
      requires: ['scopes@1'],
      optional: [],
      owns: [],
      collections: [],
      runs: [],
      contributes: [{ point: POINT_RETRIEVAL_SEARCH, kind: 'collect', stage: 'dense', phase: 'retrieve' }],
      events: { publishes: [], listens: [] },
      configSchema: EMPTY_CONFIG_SCHEMA,
    },
    contracts: { points: [...RETRIEVAL_POINTS] },
    create: (handles) => ({
      collectors: {
        dense: async (ctx, input: RetrievalSearchInput) => {
          const scopes = handles.requirePort<ScopesPort>(SCOPES_PORT);
          const actorScopes = ctx.actorId ? await scopes.listActorScopes(ctx, ctx.actorId) : [];
          const activeScopeIds = actorScopes.filter((s) => !s.revoked).map((s) => s.id);
          const scope = ctx.actorId
            ? { actorId: ctx.actorId, activeScopeIds, revoked: actorScopes.length > 0 && activeScopeIds.length === 0 }
            : undefined;
          return (docsByTenant.get(ctx.tenantId) ?? [])
            .filter((d) => isDocumentVisibleToScope(d, scope))
            .filter((d) => !input.kinds || input.kinds.includes(d.kind))
            .filter((d) => !input.sourceIds || (d.sourceId !== undefined && input.sourceIds.includes(d.sourceId)))
            .map((d) => ({ doc: d, score: similarity(input.query, d.text) }))
            .sort((a, b) => b.score - a.score)
            .slice(0, input.limit)
            .map(({ doc, score }) => ({
              id: doc.id,
              source: 'dense',
              tenantId: ctx.tenantId,
              kind: doc.kind,
              content: doc.text,
              tainted: true,
              meta: {
                score,
                ...(doc.sourceId ? { sourceId: doc.sourceId } : {}),
                ...(doc.allowedScopes ? { allowedScopes: doc.allowedScopes } : {}),
              },
            }));
        },
      },
    }),
  };
}

async function retrievalContractFixture(retriever: 'keyword' | 'dense'): Promise<RetrievalContractFixture> {
  const scopes = fakeScopes();
  const docsByTenant = new Map<string, RetrievalContractDocument[]>();
  const h = await bootKitInIsolation(retrievalKit, {
    level: 'review',
    driverDefinitions: drivers(),
    extraKits: [retriever === 'keyword' ? collectorKit() : denseCollectorKit(docsByTenant)],
    stubPorts: { [SCOPES_PORT]: scopes },
  });
  const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
  const grantedCtx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'alice' });
  const ungrantedCtx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'bob' });
  const scopeId = 'sc:ops';
  await scopes.grantScope(grantedCtx, { id: scopeId, tenantId: 'tenant-a', actorId: 'alice' });
  await scopes.grantScope(ungrantedCtx, { id: 'sc:other', tenantId: 'tenant-a', actorId: 'bob' });
  const index = h.kernel.requirePort<SearchIndexDriver>(SEARCH_INDEX_PORT);
  const retrieval = h.kernel.requirePort<RetrievalPort>(RETRIEVAL_PORT);
  return {
    retrieval,
    ctx,
    // The keyword retriever reads search-index@1; the dense one keeps its own copy.
    seed: async (tenantId, docs) => {
      await index.upsert(docs.map((d) => ({ ...d, tenantId })));
      docsByTenant.set(tenantId, [...(docsByTenant.get(tenantId) ?? []), ...docs]);
    },
    scopeId,
    grantedCtx,
    ungrantedCtx,
    revokeGrant: async () => scopes.revoke('tenant-a', scopeId),
    otherTenantCtx: h.kernel.createContext({ tenantId: 'tenant-b' }),
    cleanup: () => h.stop(),
  };
}

describe('@neusym/kit-retrieval (standalone isolation)', () => {
  for (const retriever of ['keyword', 'dense'] as const) {
    for (const tc of buildRetrievalContractCases(() => retrievalContractFixture(retriever))) {
      it(`retrieval@1 contract (${retriever} retriever): ${tc.name}`, async () => {
        await tc.run();
      });
    }
  }

  it('fails closed on revoked actor before drain, purges cache on events, and supplies retrieved-facts context', async () => {
    const scopes = fakeScopes();
    const h = await bootKitInIsolation(retrievalKit, {
      level: 'review',
      driverDefinitions: drivers(),
      extraKits: [collectorKit()],
      stubPorts: { [SCOPES_PORT]: scopes },
    });
    try {
      const adminCtx = h.kernel.createContext({ tenantId: 'tenant-a' });
      const aliceCtx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'alice' });
      await scopes.grantScope(aliceCtx, { id: 'sc:ops', tenantId: 'tenant-a', actorId: 'alice' });

      const retrieval = h.kernel.requirePort<RetrievalPort>(RETRIEVAL_PORT);
      const index = h.kernel.requirePort<SearchIndexDriver>(SEARCH_INDEX_PORT);
      await index.upsert([
        {
          id: 'c-ops',
          tenantId: 'tenant-a',
          kind: 'chunk',
          sourceId: 'src-ops',
          text: 'runbook failover drill',
          allowedScopes: ['sc:ops'],
        },
      ]);

      const miss = await retrieval.search(aliceCtx, { query: 'failover drill' });
      assert.equal(miss.fromCache, false);
      assert.equal(miss.hits.length, 1);

      const hit = await retrieval.search(aliceCtx, { query: 'failover drill' });
      assert.equal(hit.fromCache, true);
      assert.equal(hit.hits.length, 1);

      // Context collector retrieves facts on step 0
      const ctxItems = await h.kernel.runContextPipeline(
        POINT_CONTEXT_BUILD,
        aliceCtx,
        { query: 'failover drill' },
        []
      );
      assert.equal(ctxItems.length, 1);
      assert.equal(ctxItems[0]!.tainted, true);

      // Revoking Alice's scope blocks cached search immediately AND event delivery keeps cache stats purged
      scopes.revoke('tenant-a', 'sc:ops');
      const blocked = await retrieval.search(aliceCtx, { query: 'failover drill' });
      assert.equal(blocked.revoked, true);
      assert.equal(blocked.hits.length, 0);

      await h.store.commit({
        tenantId: 'tenant-a',
        events: [
          {
            type: EVENT_SCOPE_REVOKED,
            source: 'test',
            traceId: adminCtx.traceId,
            payload: { scopeId: 'sc:ops', actorId: 'alice' },
          },
        ],
      });
      await h.kernel.drainEvents('tenant-a');
      assert.equal((await retrieval.getCacheStats(aliceCtx)).entries, 0);

      // Unscoped tenant search populates cache, then source.changed / derived.invalidated purges it
      await index.upsert([
        {
          id: 'c-pub',
          tenantId: 'tenant-a',
          kind: 'chunk',
          sourceId: 'src-ops',
          text: 'runbook overview note',
        },
      ]);
      const pubHit = await retrieval.search(adminCtx, { query: 'runbook' });
      assert.equal(pubHit.hits.length, 1);
      await h.store.commit({
        tenantId: 'tenant-a',
        events: [
          {
            type: EVENT_SOURCE_CHANGED,
            source: 'test',
            traceId: adminCtx.traceId,
            payload: { sourceId: 'src-ops', action: 'updated', version: '2' },
          },
        ],
      });
      await h.kernel.drainEvents('tenant-a');
      assert.equal((await retrieval.getCacheStats(adminCtx)).entries, 0);

      await retrieval.search(adminCtx, { query: 'runbook' });
      await h.store.commit({
        tenantId: 'tenant-a',
        events: [
          {
            type: EVENT_DERIVED_INVALIDATED,
            source: 'test',
            traceId: adminCtx.traceId,
            payload: { sourceId: 'other', derivedIds: ['c-pub'] },
          },
        ],
      });
      await h.kernel.drainEvents('tenant-a');
      assert.equal((await retrieval.getCacheStats(adminCtx)).entries, 0);
    } finally {
      await h.stop();
    }
  });

  it('review #74: a memory claim changed or invalidated through memory@1 evicts the results that cached it', async () => {
    const h = await bootKitInIsolation(retrievalKit, {
      level: 'review',
      driverDefinitions: drivers(),
      extraKits: [collectorKit()],
      stubPorts: { [SCOPES_PORT]: fakeScopes() },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
      const retrieval = h.kernel.requirePort<RetrievalPort>(RETRIEVAL_PORT);
      const index = h.kernel.requirePort<SearchIndexDriver>(SEARCH_INDEX_PORT);
      // memory@1 indexes claim "claim-1" under its own document id.
      await index.upsert([
        { id: memoryIndexDocId('claim-1'), tenantId: 'tenant-a', kind: 'memory_claim', text: 'rollback window rule' },
      ]);
      const memoryEvent = async (type: string, payload: Record<string, unknown>) => {
        await h.store.commit({
          tenantId: 'tenant-a',
          events: [{ type, source: 'test', traceId: ctx.traceId, payload }],
        });
        await h.kernel.drainEvents('tenant-a');
      };

      await retrieval.search(ctx, { query: 'rollback window' });
      assert.equal((await retrieval.getCacheStats(ctx)).entries, 1);
      await memoryEvent(EVENT_MEMORY_CHANGED, { claimId: 'claim-1', action: 'invalidated' });
      assert.equal((await retrieval.getCacheStats(ctx)).entries, 0);

      // Lineage names the claim id, not the index document id.
      await retrieval.search(ctx, { query: 'rollback window' });
      assert.equal((await retrieval.getCacheStats(ctx)).entries, 1);
      await memoryEvent(EVENT_DERIVED_INVALIDATED, { sourceId: 'src-x', derivedIds: ['claim-1'] });
      assert.equal((await retrieval.getCacheStats(ctx)).entries, 0);
    } finally {
      await h.stop();
    }
  });

  it('review #75: new sources clear cached results, entries expire, and the cache is bounded', async () => {
    const clock = new FakeClock(1_700_000_000_000);
    const h = await bootKitInIsolation(retrievalKit, {
      level: 'review',
      driverDefinitions: drivers(),
      extraKits: [collectorKit()],
      stubPorts: { [SCOPES_PORT]: fakeScopes() },
      kitConfig: { cacheTtlSeconds: 60, maxCacheEntries: 3 },
      clock,
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
      const retrieval = h.kernel.requirePort<RetrievalPort>(RETRIEVAL_PORT);
      const index = h.kernel.requirePort<SearchIndexDriver>(SEARCH_INDEX_PORT);

      // A search cached as empty is not served once a matching source is added.
      assert.equal((await retrieval.search(ctx, { query: 'escalation policy' })).hits.length, 0);
      await index.upsert([
        { id: 'c-esc', tenantId: 'tenant-a', kind: 'chunk', sourceId: 'src-esc', text: 'escalation policy' },
      ]);
      await h.store.commit({
        tenantId: 'tenant-a',
        events: [
          {
            type: EVENT_SOURCE_CHANGED,
            source: 'test',
            traceId: ctx.traceId,
            payload: { sourceId: 'src-esc', action: 'added', version: '1' },
          },
        ],
      });
      await h.kernel.drainEvents('tenant-a');
      const afterAdd = await retrieval.search(ctx, { query: 'escalation policy' });
      assert.equal(afterAdd.fromCache, false);
      assert.equal(afterAdd.hits.length, 1);

      // Entries are reused within the TTL and recomputed after it.
      assert.equal((await retrieval.search(ctx, { query: 'escalation policy' })).fromCache, true);
      clock.advance(61_000);
      assert.equal((await retrieval.search(ctx, { query: 'escalation policy' })).fromCache, false);

      // At most maxCacheEntries results are kept; the oldest go first.
      for (const q of ['alpha', 'bravo', 'charlie', 'delta']) {
        clock.advance(1_000);
        await retrieval.search(ctx, { query: q });
      }
      assert.equal((await retrieval.getCacheStats(ctx)).entries, 3);
      assert.equal((await retrieval.search(ctx, { query: 'delta' })).fromCache, true);
      assert.equal((await retrieval.search(ctx, { query: 'escalation policy' })).fromCache, false);
    } finally {
      await h.stop();
    }
  });

  it('Z12 in depth: a hit a retriever returns despite its scopes never reaches the caller', async () => {
    // A retriever that forgets the caller's scopes.
    const leaky: KitDefinition = {
      manifest: {
        id: 'stub-leaky-retriever',
        version: '0.1.0',
        needs: { minLevel: 'review' },
        provides: [],
        // Z12 makes it declare scopes@1; it just never asks.
        requires: ['scopes@1'],
        optional: [],
        owns: [],
        collections: [],
        runs: [],
        contributes: [{ point: POINT_RETRIEVAL_SEARCH, kind: 'collect', stage: 'leaky', phase: 'retrieve' }],
        events: { publishes: [], listens: [] },
        configSchema: EMPTY_CONFIG_SCHEMA,
      },
      contracts: { points: [...RETRIEVAL_POINTS] },
      create: () => ({
        collectors: {
          leaky: async (ctx) => [
            { id: 'hr-1', source: 'leaky', tenantId: ctx.tenantId, kind: 'chunk', content: 'salary bands', tainted: true, meta: { allowedScopes: ['sc:hr'] } },
            {
              id: 'joint-1',
              source: 'leaky',
              tenantId: ctx.tenantId,
              kind: 'kg_summary',
              content: 'joint summary',
              tainted: true,
              meta: { metadata: { requiredScopeSets: [['sc:eng'], ['sc:hr']] } },
            },
            { id: 'mine-1', source: 'leaky', tenantId: ctx.tenantId, kind: 'chunk', content: 'private', tainted: true, meta: { allowedActors: ['bob'] } },
            { id: 'open-1', source: 'leaky', tenantId: ctx.tenantId, kind: 'chunk', content: 'open', tainted: true },
          ],
        },
      }),
    };
    const scopes = fakeScopes();
    const h = await bootKitInIsolation(retrievalKit, {
      level: 'review',
      driverDefinitions: drivers(),
      extraKits: [leaky],
      stubPorts: { [SCOPES_PORT]: scopes },
    });
    try {
      const alice = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'alice' });
      await scopes.grantScope(alice, { id: 'sc:eng', tenantId: 'tenant-a', actorId: 'alice' });
      const retrieval = h.kernel.requirePort<RetrievalPort>(RETRIEVAL_PORT);
      const res = await retrieval.search(alice, { query: 'anything' });
      assert.deepEqual(res.hits.map((hit) => hit.id), ['open-1']);
    } finally {
      await h.stop();
    }
  });

  it('review #73: unverified memory stays out of context, including documents indexed before the candidate flag', async () => {
    const h = await bootKitInIsolation(retrievalKit, {
      level: 'review',
      driverDefinitions: drivers(),
      extraKits: [collectorKit()],
      stubPorts: { [SCOPES_PORT]: fakeScopes() },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
      const index = h.kernel.requirePort<SearchIndexDriver>(SEARCH_INDEX_PORT);
      const doc = (id: string, metadata: Record<string, unknown>) => ({
        id,
        tenantId: 'tenant-a',
        kind: 'memory',
        text: 'deploy freeze policy',
        metadata,
      });
      await index.upsert([
        doc('mem:verified', { claimStatus: 'verified', candidate: false }),
        doc('mem:flagged', { claimStatus: 'candidate', candidate: true }),
        doc('mem:legacy', { claimStatus: 'candidate' }),
        doc('mem:invalidated', { claimStatus: 'invalidated' }),
      ]);
      const items = await h.kernel.runContextPipeline(POINT_CONTEXT_BUILD, ctx, {
        taskId: 't-1',
        runId: 'r-1',
        step: 0,
        query: 'deploy freeze policy',
      });
      assert.deepEqual(items.map((i) => i.id), ['ret:mem:verified']);
    } finally {
      await h.stop();
    }
  });

  it('a search does not cache hits that an invalidation during the search made stale', async () => {
    let duringSearch: (() => Promise<void>) | undefined;
    const h = await bootKitInIsolation(retrievalKit, {
      level: 'review',
      driverDefinitions: drivers(),
      extraKits: [
        collectorKit({
          afterSearch: async () => {
            const run = duringSearch;
            duringSearch = undefined;
            await run?.();
          },
        }),
      ],
      stubPorts: { [SCOPES_PORT]: fakeScopes() },
      kitConfig: { cacheTtlSeconds: 0 },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
      const retrieval = h.kernel.requirePort<RetrievalPort>(RETRIEVAL_PORT);
      const index = h.kernel.requirePort<SearchIndexDriver>(SEARCH_INDEX_PORT);
      await index.upsert([{ id: 'c-old', tenantId: 'tenant-a', kind: 'chunk', sourceId: 'src-old', text: 'legacy payroll runbook' }]);

      // The source is deleted, and its source.changed invalidation runs, after this search read the
      // chunk but before it wrote its cache entry.
      duringSearch = async () => {
        await index.delete('tenant-a', ['c-old']);
        await retrieval.invalidateCache(ctx, { sourceId: 'src-old' });
      };
      const inFlight = await retrieval.search(ctx, { query: 'payroll runbook' });
      assert.equal(duringSearch, undefined, 'the invalidation ran during the search');
      assert.deepEqual(inFlight.hits.map((hit) => hit.id), ['c-old']);

      // With no TTL, a stale entry would serve the deleted chunk forever.
      const next = await retrieval.search(ctx, { query: 'payroll runbook' });
      assert.equal(next.fromCache, false);
      assert.deepEqual(next.hits, []);
      // Searches with no invalidation in between cache as before.
      assert.equal((await retrieval.search(ctx, { query: 'payroll runbook' })).fromCache, true);
    } finally {
      await h.stop();
    }
  });

  it('cache upkeep touches only the documents of the searches involved, not the whole tenant cache', async () => {
    const seen = { tenantScans: 0, writes: [] as WriteOp[] };
    const countingStore: DriverDefinition = {
      ...memoryStoreDriver,
      async create(env, config) {
        const inner = (await memoryStoreDriver.create(env, config)) as StoreSlot;
        return new Proxy(inner, {
          get(target, prop, receiver) {
            const value = Reflect.get(target, prop, receiver) as unknown;
            if (typeof value !== 'function') return value;
            const bound = (value as (...args: unknown[]) => unknown).bind(target);
            if (prop === 'query') {
              return (tenantId: string, collection: string, filter: QueryByIndex) => {
                if (collection === 'retrieval_cache' && filter.index === 'by_tenant') seen.tenantScans++;
                return bound(tenantId, collection, filter);
              };
            }
            if (prop === 'commit') {
              return (request: CommitRequest) => {
                seen.writes.push(...(request.writes ?? []).filter((w) => w.collection === 'retrieval_cache'));
                return bound(request);
              };
            }
            return bound;
          },
        });
      },
    };
    const h = await bootKitInIsolation(retrievalKit, {
      level: 'review',
      driverDefinitions: new Map<string, DriverDefinition>([...drivers(), ['store', countingStore]]),
      extraKits: [collectorKit()],
      stubPorts: { [SCOPES_PORT]: fakeScopes() },
      kitConfig: { cacheTtlSeconds: 0, maxCacheEntries: 50 },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
      const retrieval = h.kernel.requirePort<RetrievalPort>(RETRIEVAL_PORT);
      const index = h.kernel.requirePort<SearchIndexDriver>(SEARCH_INDEX_PORT);
      await index.upsert([{ id: 'c-1', tenantId: 'tenant-a', kind: 'chunk', sourceId: 'src-1', text: 'release checklist' }]);
      for (let i = 0; i < 20; i++) await retrieval.search(ctx, { query: `release checklist ${i}` });
      const reset = () => {
        seen.tenantScans = 0;
        seen.writes = [];
      };

      // A miss reads its own entry and the cache's size, not every entry and dependency.
      reset();
      assert.equal((await retrieval.search(ctx, { query: 'release checklist new' })).fromCache, false);
      assert.equal(seen.tenantScans, 0, 'a miss scanned the tenant cache');

      // Ten cache hits write the shared stats at most once, and still all count.
      const before = await retrieval.getCacheStats(ctx);
      reset();
      for (let i = 0; i < 10; i++) {
        assert.equal((await retrieval.search(ctx, { query: 'release checklist new' })).fromCache, true);
      }
      assert.ok(seen.writes.length <= 1, `ten hits made ${seen.writes.length} cache writes`);
      assert.equal((await retrieval.getCacheStats(ctx)).hits, before.hits + 10);

      // A new source still retires every cached result, without deleting them one by one.
      reset();
      await h.store.commit({
        tenantId: 'tenant-a',
        events: [
          {
            type: EVENT_SOURCE_CHANGED,
            source: 'test',
            traceId: ctx.traceId,
            payload: { sourceId: 'src-2', action: 'added', version: '1' },
          },
        ],
      });
      await h.kernel.drainEvents('tenant-a');
      assert.equal(seen.tenantScans, 0, 'the invalidation scanned the tenant cache');
      assert.deepEqual(seen.writes.filter((w) => w.kind === 'delete'), []);
      assert.equal((await retrieval.getCacheStats(ctx)).entries, 0);
      assert.equal((await retrieval.search(ctx, { query: 'release checklist new' })).fromCache, false);
      assert.equal((await retrieval.search(ctx, { query: 'release checklist new' })).fromCache, true);
    } finally {
      await h.stop();
    }
  });

  it('review #75: a search that loses the race to write or evict cache entries still returns its hits', async () => {
    // Another search commits the same cache documents between this search's read and its write.
    let loseNextCacheWrite = false;
    const racingStore: DriverDefinition = {
      ...memoryStoreDriver,
      async create(env, config) {
        const inner = (await memoryStoreDriver.create(env, config)) as StoreSlot;
        return new Proxy(inner, {
          get(target, prop, receiver) {
            const value = Reflect.get(target, prop, receiver) as unknown;
            if (typeof value !== 'function') return value;
            const bound = (value as (...args: unknown[]) => unknown).bind(target);
            if (prop !== 'commit') return bound;
            return async (request: CommitRequest) => {
              const writesEntry = request.writes?.some(
                (w) => w.kind === 'put' && (w.data as { recordKind?: unknown } | undefined)?.recordKind === 'cache_entry'
              );
              if (loseNextCacheWrite && writesEntry) {
                loseNextCacheWrite = false;
                throw new StoreError('CAS_CONFLICT', 'another search wrote this cache entry first');
              }
              return bound(request);
            };
          },
        });
      },
    };
    const h = await bootKitInIsolation(retrievalKit, {
      level: 'review',
      driverDefinitions: new Map<string, DriverDefinition>([...drivers(), ['store', racingStore]]),
      extraKits: [collectorKit()],
      stubPorts: { [SCOPES_PORT]: fakeScopes() },
      kitConfig: { maxCacheEntries: 1 },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
      const retrieval = h.kernel.requirePort<RetrievalPort>(RETRIEVAL_PORT);
      const index = h.kernel.requirePort<SearchIndexDriver>(SEARCH_INDEX_PORT);
      await index.upsert([{ id: 'c-1', tenantId: 'tenant-a', kind: 'chunk', sourceId: 'src-1', text: 'rollback runbook' }]);
      await retrieval.search(ctx, { query: 'warm' });
      loseNextCacheWrite = true;
      const lost = await retrieval.search(ctx, { query: 'rollback runbook' });
      assert.equal(loseNextCacheWrite, false, 'the conflict was injected');
      assert.equal(lost.fromCache, false);
      assert.equal(lost.hits[0]?.id, 'c-1');
      // The next search caches normally.
      await retrieval.search(ctx, { query: 'rollback runbook' });
      assert.equal((await retrieval.search(ctx, { query: 'rollback runbook' })).fromCache, true);
    } finally {
      await h.stop();
    }
  });

  it('retries overlapping concurrent invalidateCache calls on CAS_CONFLICT without leaving remaining keys stale', async () => {
    const scopes = fakeScopes();
    const h = await bootKitInIsolation(retrievalKit, {
      level: 'review',
      driverDefinitions: drivers(),
      extraKits: [collectorKit()],
      stubPorts: { [SCOPES_PORT]: scopes },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'user-1' });
      await scopes.grantScope(ctx, { id: 's1', tenantId: 'tenant-a', actorId: 'user-1' });
      const retrieval = h.kernel.requirePort<RetrievalPort>(RETRIEVAL_PORT);
      const index = h.kernel.requirePort<SearchIndexDriver>(SEARCH_INDEX_PORT);
      await index.upsert([
        { id: 'doc-1', tenantId: 'tenant-a', kind: 'chunk', sourceId: 'doc-1', text: 'alpha report', allowedScopes: ['s1'] },
        { id: 'doc-2', tenantId: 'tenant-a', kind: 'chunk', sourceId: 'doc-2', text: 'beta report', allowedScopes: ['s1'] },
      ]);

      // Populate cache for both s1-scoped queries
      assert.equal((await retrieval.search(ctx, { query: 'alpha' })).fromCache, false);
      assert.equal((await retrieval.search(ctx, { query: 'beta' })).fromCache, false);
      assert.equal((await retrieval.search(ctx, { query: 'alpha' })).fromCache, true);
      assert.equal((await retrieval.search(ctx, { query: 'beta' })).fromCache, true);

      // Overlapping invalidations: sourceId 'doc-1' hits alpha while scopeId 's1' hits both alpha and beta.
      await Promise.all([
        retrieval.invalidateCache(ctx, { sourceId: 'doc-1' }),
        retrieval.invalidateCache(ctx, { scopeId: 's1' }),
      ]);

      // Neither alpha nor beta may be served stale from cache.
      assert.equal((await retrieval.search(ctx, { query: 'alpha' })).fromCache, false);
      assert.equal((await retrieval.search(ctx, { query: 'beta' })).fromCache, false);
    } finally {
      await h.stop();
    }
  });
});
