import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SEARCH_INDEX_PORT, type SearchIndexDriver, type SearchIndexKitPort } from '@neusym/contract-search-index';
import {
  CODE_SOURCE_WRITE_DENIED,
  EVENT_SOURCE_CHANGED,
  INGESTION_PORT,
  buildIngestionContractCases,
  type IngestionPort,
  type SourceChangedPayload,
} from '@neusym/contract-ingestion';
import { SCOPES_PORT, type ScopesPort } from '@neusym/contract-scopes';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memorySearchIndexDriver from '@neusym/driver-search-index-memory';
import memoryStoreDriver from '@neusym/driver-store-memory';
import { EMPTY_CONFIG_SCHEMA, type DriverDefinition, type KitDefinition, type RuntimeContext, type RuntimeHandles } from '@neusym/sdk';
import { bootKitInIsolation } from '@neusym/testkit';
import ingestionKit from '../src/index.js';

const drivers = (): Map<string, DriverDefinition> =>
  new Map<string, DriverDefinition>([
    ['store', memoryStoreDriver],
    ['bus', inprocBusDriver],
    ['search-index', memorySearchIndexDriver],
  ]);

const permissiveScopesStub = (): ScopesPort => ({
  async grantScope(_ctx, scope) {
    return { ...scope, revoked: false };
  },
  async revokeScope() {},
  async listActorScopes() {
    return [];
  },
  async getActorScope() {
    return undefined;
  },
  async isProducerAllowed() {
    return true;
  },
});

describe('@neusym/kit-ingestion (standalone isolation)', () => {
  for (const tc of buildIngestionContractCases(async () => {
    const h = await bootKitInIsolation(ingestionKit, {
      level: 'review',
      driverDefinitions: drivers(),
      stubPorts: { [SCOPES_PORT]: permissiveScopesStub() },
    });
    const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
    const otherTenantCtx = h.kernel.createContext({ tenantId: 'tenant-b' });
    const ingestion = h.kernel.requirePort<IngestionPort>(INGESTION_PORT);
    return { ingestion, ctx, otherTenantCtx, cleanup: () => h.stop() };
  })) {
    it(tc.name, async () => {
      await tc.run();
    });
  }

  it('review #2: a kit cannot reach another tenant through search-index@1', async () => {
    // A kit beside ingestion, holding search-index@1 the way every kit does: through its own handles.
    let kitHandles!: RuntimeHandles;
    const probeKit: KitDefinition = {
      manifest: {
        id: 'index-probe',
        version: '0.1.0',
        needs: { minLevel: 'review' },
        provides: [],
        requires: [],
        optional: [SEARCH_INDEX_PORT],
        owns: [],
        collections: [],
        runs: [],
        contributes: [],
        events: { publishes: [], listens: [] },
        configSchema: EMPTY_CONFIG_SCHEMA,
      },
      create(handles) {
        kitHandles = handles;
        return {};
      },
    };
    const h = await bootKitInIsolation(ingestionKit, {
      level: 'review',
      driverDefinitions: drivers(),
      extraKits: [probeKit],
      stubPorts: { [SCOPES_PORT]: permissiveScopesStub() },
    });
    try {
      const a = h.kernel.createContext({ tenantId: 'tenant-a' });
      const b = h.kernel.createContext({ tenantId: 'tenant-b' });
      // The host (trusted, raw driver) holds one of tenant A's chunks.
      const raw = h.kernel.requirePort<SearchIndexDriver>(SEARCH_INDEX_PORT);
      await raw.upsert([{ id: 'deal:c0', tenantId: 'tenant-a', kind: 'chunk', sourceId: 'deal', text: 'Tenant A merger plan.' }]);

      const index = kitHandles.requirePort<SearchIndexKitPort>(SEARCH_INDEX_PORT);
      const mismatch = (err: unknown): boolean => (err as { code?: unknown }).code === 'CONTEXT_TENANT_MISMATCH';
      // From tenant B, naming tenant A is refused, for reads and writes alike.
      await assert.rejects(async () => index.get(b, 'tenant-a', 'deal:c0'), mismatch);
      await assert.rejects(async () => index.search(b, { tenantId: 'tenant-a', query: 'merger' }), mismatch);
      await assert.rejects(async () => index.count(b, 'tenant-a'), mismatch);
      await assert.rejects(async () => index.delete(b, 'tenant-a', ['deal:c0']), mismatch);
      await assert.rejects(async () => index.deleteBySource(b, 'tenant-a', 'deal'), mismatch);
      const planted = { id: 'planted', tenantId: 'tenant-a', kind: 'chunk', text: 'Planted by tenant B.' };
      await assert.rejects(async () => index.upsert(b, [planted]), mismatch);
      // One foreign document refuses the whole batch.
      await assert.rejects(
        async () => index.upsert(b, [{ ...planted, id: 'own', tenantId: 'tenant-b' }, planted]),
        mismatch
      );
      // Nor can the kit rewrite its context's tenant.
      const forged = { ...b, tenantId: 'tenant-a' } as RuntimeContext;
      await assert.rejects(async () => index.get(forged, 'tenant-a', 'deal:c0'), mismatch);

      // Nothing was deleted or planted.
      assert.equal(await raw.count('tenant-a'), 1);
      assert.equal(await raw.get('tenant-a', 'planted'), undefined);
      assert.equal(await raw.count('tenant-b'), 0);
      // The kit's own tenant goes through, and so does the real kit's indexing.
      assert.equal((await index.get(a, 'tenant-a', 'deal:c0'))?.text, 'Tenant A merger plan.');
      const ingestion = h.kernel.requirePort<IngestionPort>(INGESTION_PORT);
      const { chunks } = await ingestion.ingestSource(b, { externalId: 'doc:own', content: 'Tenant B roadmap.' });
      assert.equal(await index.count(b, 'tenant-b'), chunks.length);
    } finally {
      await h.stop();
    }
  });

  it('review #80: reads show a source only to actors and scopes it allows', async () => {
    const scopesOf: Record<string, string[]> = { alice: ['sc:eng'], bob: ['sc:hr'] };
    const scopes: ScopesPort = {
      ...permissiveScopesStub(),
      async listActorScopes(ctx, actorId) {
        return (scopesOf[actorId] ?? []).map((id) => ({ id, tenantId: ctx.tenantId, actorId, revoked: false }));
      },
    };
    const h = await bootKitInIsolation(ingestionKit, {
      level: 'review',
      driverDefinitions: drivers(),
      stubPorts: { [SCOPES_PORT]: scopes },
    });
    try {
      const ingestion = h.kernel.requirePort<IngestionPort>(INGESTION_PORT);
      const host = h.kernel.createContext({ tenantId: 'tenant-a' });
      const alice = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'alice' });
      const bob = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'bob' });
      const hr = await ingestion.ingestSource(host, { externalId: 'doc:pay', content: 'Salary bands.', allowedScopes: ['sc:hr'] });
      const mine = await ingestion.ingestSource(host, { externalId: 'doc:mine', content: 'Alice notes.', allowedActors: ['alice'] });

      assert.equal(await ingestion.getSource(alice, hr.doc.id), undefined);
      assert.equal(await ingestion.getSourceByExternalId(alice, 'doc:pay'), undefined);
      assert.deepEqual(await ingestion.listChunks(alice, hr.doc.id), []);
      assert.deepEqual((await ingestion.listSources(alice)).map((d) => d.externalId), ['doc:mine']);

      assert.equal((await ingestion.getSource(bob, hr.doc.id))?.externalId, 'doc:pay');
      assert.equal((await ingestion.listChunks(bob, hr.doc.id)).length, 1);
      assert.equal(await ingestion.getSource(bob, mine.doc.id), undefined);
      // The host reads everything.
      assert.equal((await ingestion.listSources(host)).length, 2);
    } finally {
      await h.stop();
    }
  });

  it('lets only an actor who may read a source overwrite or delete it', async () => {
    const scopesOf: Record<string, string[]> = { alice: ['sc:eng'], bob: ['sc:hr'] };
    const scopes: ScopesPort = {
      ...permissiveScopesStub(),
      async listActorScopes(ctx, actorId) {
        return (scopesOf[actorId] ?? []).map((id) => ({ id, tenantId: ctx.tenantId, actorId, revoked: false }));
      },
    };
    const h = await bootKitInIsolation(ingestionKit, {
      level: 'review',
      driverDefinitions: drivers(),
      stubPorts: { [SCOPES_PORT]: scopes },
    });
    try {
      const ingestion = h.kernel.requirePort<IngestionPort>(INGESTION_PORT);
      const index = h.kernel.requirePort<SearchIndexDriver>(SEARCH_INDEX_PORT);
      const host = h.kernel.createContext({ tenantId: 'tenant-a' });
      const alice = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'alice' });
      const bob = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'bob' });
      const pay = { externalId: 'doc:pay', content: 'Salary bands.', allowedScopes: ['sc:hr'] };
      const hr = await ingestion.ingestSource(host, pay);
      const notes = await ingestion.ingestSource(host, { externalId: 'doc:notes', content: 'Alice notes.', allowedActors: ['alice'] });
      const denied = (err: unknown): boolean => (err as { code?: unknown }).code === CODE_SOURCE_WRITE_DENIED;

      // Alice cannot read the HR source, so she can neither replace it (dropping its scopes) nor delete it.
      await assert.rejects(ingestion.ingestSource(alice, { externalId: 'doc:pay', content: 'Everyone gets a raise.' }), denied);
      // Not even with the same content, which would hand her the stored record.
      await assert.rejects(ingestion.ingestSource(alice, pay), denied);
      assert.deepEqual(await ingestion.deleteSource(alice, hr.doc.id), { deleted: false, sourceId: hr.doc.id, removedChunks: 0 });
      const kept = await ingestion.getSource(bob, hr.doc.id);
      assert.equal(kept?.status, 'active');
      assert.equal(kept?.content, 'Salary bands.');
      assert.deepEqual(kept?.allowedScopes, ['sc:hr']);
      assert.equal(kept?.version, 1);
      assert.equal(await index.count('tenant-a', { sourceId: hr.doc.id }), 1);
      // The same for a source limited to named actors.
      await assert.rejects(ingestion.ingestSource(bob, { externalId: 'doc:notes', content: 'Bob was here.' }), denied);
      assert.equal((await ingestion.deleteSource(bob, notes.doc.id)).deleted, false);
      assert.equal((await ingestion.getSource(alice, notes.doc.id))?.content, 'Alice notes.');

      // An actor who may read it can update and delete it.
      const updated = await ingestion.ingestSource(bob, { ...pay, content: 'Salary bands 2027.' });
      assert.equal(updated.doc.version, 2);
      assert.equal((await ingestion.deleteSource(bob, hr.doc.id)).deleted, true);
      assert.equal(await index.count('tenant-a', { sourceId: hr.doc.id }), 0);
      // Sources the actor may read, and new ones, stay writable.
      assert.equal((await ingestion.ingestSource(alice, { externalId: 'doc:notes', content: 'Alice notes v2.', allowedActors: ['alice'] })).doc.version, 2);
      assert.equal((await ingestion.ingestSource(alice, { externalId: 'doc:new', content: 'Fresh.' })).changed, true);
    } finally {
      await h.stop();
    }
  });

  it('review #80: ingesting the same content again indexes a source whose indexing failed', async () => {
    let failUpserts = 1;
    const flakyIndex: DriverDefinition = {
      ...memorySearchIndexDriver,
      async create(env, config) {
        const inner = (await memorySearchIndexDriver.create(env, config)) as SearchIndexDriver;
        return new Proxy(inner, {
          get(target, prop, receiver) {
            const value = Reflect.get(target, prop, receiver) as unknown;
            if (typeof value !== 'function') return value;
            const bound = (value as (...args: unknown[]) => unknown).bind(target);
            if (prop !== 'upsert') return bound;
            return async (...args: unknown[]) => {
              if (failUpserts-- > 0) throw new Error('index unavailable');
              return bound(...args);
            };
          },
        });
      },
    };
    const h = await bootKitInIsolation(ingestionKit, {
      level: 'review',
      driverDefinitions: new Map<string, DriverDefinition>([...drivers(), ['search-index', flakyIndex]]),
      stubPorts: { [SCOPES_PORT]: permissiveScopesStub() },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
      const ingestion = h.kernel.requirePort<IngestionPort>(INGESTION_PORT);
      const index = h.kernel.requirePort<SearchIndexDriver>(SEARCH_INDEX_PORT);
      const input = { externalId: 'doc:runbook', content: 'Rollback runbook steps.' };
      await assert.rejects(ingestion.ingestSource(ctx, input), /index unavailable/);
      assert.equal((await index.search({ tenantId: 'tenant-a', query: 'rollback runbook', limit: 5 })).length, 0);

      const again = await ingestion.ingestSource(ctx, input);
      assert.equal(again.changed, false);
      assert.equal(again.doc.indexedContentHash, again.doc.contentHash);
      assert.equal((await index.search({ tenantId: 'tenant-a', query: 'rollback runbook', limit: 5 })).length, 1);
    } finally {
      await h.stop();
    }
  });

  it('keeps one source per externalId when first ingests race', async () => {
    const h = await bootKitInIsolation(ingestionKit, {
      level: 'review',
      driverDefinitions: drivers(),
      stubPorts: { [SCOPES_PORT]: permissiveScopesStub() },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
      const ingestion = h.kernel.requirePort<IngestionPort>(INGESTION_PORT);
      const index = h.kernel.requirePort<SearchIndexDriver>(SEARCH_INDEX_PORT);

      const results = await Promise.all([
        ingestion.ingestSource(ctx, { externalId: 'mail:42', content: 'First copy of the message.' }),
        ingestion.ingestSource(ctx, { externalId: 'mail:42', content: 'Second copy of the message.' }),
        ingestion.ingestSource(ctx, { externalId: 'mail:42', content: 'First copy of the message.' }),
      ]);
      const sources = await ingestion.listSources(ctx, { includeDeleted: true });
      assert.equal(sources.length, 1, 'one source for the externalId');
      assert.deepEqual(new Set(results.map((r) => r.doc.id)), new Set([sources[0]!.id]));
      const stored = await ingestion.getSourceByExternalId(ctx, 'mail:42');
      assert.equal(stored?.id, sources[0]!.id);
      // Only the stored version's chunks are indexed.
      assert.equal(await index.count('tenant-a'), stored!.chunkCount);
      assert.equal((await ingestion.listChunks(ctx, stored!.id)).length, stored!.chunkCount);

      // Racing updates of an existing source both land, one after the other.
      const [a, b] = await Promise.all([
        ingestion.ingestSource(ctx, { externalId: 'mail:42', content: 'Third copy.' }),
        ingestion.ingestSource(ctx, { externalId: 'mail:42', content: 'Fourth copy.' }),
      ]);
      assert.deepEqual([a.doc.id, b.doc.id], [stored!.id, stored!.id]);
      assert.equal((await ingestion.getSourceByExternalId(ctx, 'mail:42'))?.version, stored!.version + 2);
      assert.equal((await ingestion.listSources(ctx, { includeDeleted: true })).length, 1);
    } finally {
      await h.stop();
    }
  });

  it('leaves the index holding the stored version when racing ingests index out of order', async () => {
    // The first upsert is held back, so it lands after the second ingest has indexed its chunks.
    let holdFirst = true;
    const slowIndex: DriverDefinition = {
      ...memorySearchIndexDriver,
      async create(env, config) {
        const inner = (await memorySearchIndexDriver.create(env, config)) as SearchIndexDriver;
        return new Proxy(inner, {
          get(target, prop, receiver) {
            const value = Reflect.get(target, prop, receiver) as unknown;
            if (typeof value !== 'function') return value;
            const bound = (value as (...args: unknown[]) => unknown).bind(target);
            if (prop !== 'upsert') return bound;
            return async (...args: unknown[]) => {
              if (holdFirst) {
                holdFirst = false;
                await new Promise((resolve) => setTimeout(resolve, 20));
              }
              return bound(...args);
            };
          },
        });
      },
    };
    const h = await bootKitInIsolation(ingestionKit, {
      level: 'review',
      driverDefinitions: new Map<string, DriverDefinition>([...drivers(), ['search-index', slowIndex]]),
      kitConfig: { defaultChunkSize: 64, defaultChunkOverlap: 0 },
      stubPorts: { [SCOPES_PORT]: permissiveScopesStub() },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
      const ingestion = h.kernel.requirePort<IngestionPort>(INGESTION_PORT);
      const index = h.kernel.requirePort<SearchIndexDriver>(SEARCH_INDEX_PORT);
      const long = 'Alpha runbook paragraph that is long enough to need several chunks of sixty-four characters each.';
      await Promise.all([
        ingestion.ingestSource(ctx, { externalId: 'doc:race', content: long }),
        ingestion.ingestSource(ctx, { externalId: 'doc:race', content: 'Beta short note.' }),
      ]);
      const stored = await ingestion.getSourceByExternalId(ctx, 'doc:race');
      assert.ok(stored);
      const hits = await index.search({ tenantId: 'tenant-a', query: 'alpha beta runbook note', limit: 10 });
      assert.deepEqual(
        hits.map((hit) => hit.text).sort(),
        (await ingestion.listChunks(ctx, stored.id)).map((c) => c.text).sort(),
        'the index holds exactly the stored chunks'
      );
      assert.equal(await index.count('tenant-a'), stored.chunkCount);
    } finally {
      await h.stop();
    }
  });

  it('chunks large documents, replaces stale index entries on update, clears on delete, and emits source.changed', async () => {
    const h = await bootKitInIsolation(ingestionKit, {
      level: 'review',
      driverDefinitions: drivers(),
      kitConfig: { defaultChunkSize: 64, defaultChunkOverlap: 16 },
      stubPorts: { [SCOPES_PORT]: permissiveScopesStub() },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
      const ingestion = h.kernel.requirePort<IngestionPort>(INGESTION_PORT);
      const index = h.kernel.requirePort<SearchIndexDriver>(SEARCH_INDEX_PORT);

      const first = await ingestion.ingestSource(ctx, {
        externalId: 'doc:runbook',
        title: 'Failover Guide',
        content:
          'Alpha failover step one ensures standby readiness. Beta replica check validates quorum health before switchover.',
      });
      assert.equal(first.chunks.length, 2);
      assert.equal(await index.count('tenant-a'), 2);
      assert.equal(
        (await index.search({ tenantId: 'tenant-a', query: 'standby readiness' })).length,
        1
      );

      const updated = await ingestion.ingestSource(ctx, {
        externalId: 'doc:runbook',
        title: 'Failover Guide v2',
        content: 'Gamma new procedure completely replaces standby checklist.',
      });
      assert.equal(updated.doc.version, 2);
      assert.equal(updated.chunks.length, 1);
      assert.equal(await index.count('tenant-a'), 1);
      assert.equal(
        (await index.search({ tenantId: 'tenant-a', query: 'quorum health' })).length,
        0
      );
      assert.equal(
        (await index.search({ tenantId: 'tenant-a', query: 'gamma procedure' })).length,
        1
      );

      await ingestion.deleteSource(ctx, first.doc.id);
      assert.equal(await index.count('tenant-a'), 0);

      const events = await h.kernel.readEvents(ctx.tenantId, { types: [EVENT_SOURCE_CHANGED] });
      assert.deepEqual(
        events.map((e) => (e.payload as SourceChangedPayload).action),
        ['added', 'updated', 'deleted']
      );
    } finally {
      await h.stop();
    }
  });
});
