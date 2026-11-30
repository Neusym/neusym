import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SEARCH_INDEX_PORT, type SearchIndexDriver } from '@neusym/contract-search-index';
import { EVENT_SOURCE_CHANGED } from '@neusym/contract-ingestion';
import { POINT_RETRIEVAL_SEARCH } from '@neusym/contract-retrieval';
import { SCOPES_PORT, type ScopeRecord, type ScopesPort } from '@neusym/contract-scopes';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memorySearchIndexDriver from '@neusym/driver-search-index-memory';
import memoryStoreDriver from '@neusym/driver-store-memory';
import type { DriverDefinition } from '@neusym/sdk';
import { bootKitInIsolation } from '@neusym/testkit';
import searchKeywordKit from '../src/index.js';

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

describe('@neusym/kit-search-keyword (standalone isolation)', () => {
  it('collects scope-filtered keyword results, blocks revoked actors, and cleans deleted sources', async () => {
    const scopes = fakeScopes();
    const h = await bootKitInIsolation(searchKeywordKit, {
      level: 'review',
      driverDefinitions: drivers(),
      stubPorts: { [SCOPES_PORT]: scopes },
    });
    try {
      const adminCtx = h.kernel.createContext({ tenantId: 'tenant-a' });
      const aliceCtx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'alice' });
      const bobCtx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'bob' });

      await scopes.grantScope(aliceCtx, { id: 'sc:finance', tenantId: 'tenant-a', actorId: 'alice' });
      await scopes.grantScope(bobCtx, { id: 'sc:eng', tenantId: 'tenant-a', actorId: 'bob' });

      const index = h.kernel.requirePort<SearchIndexDriver>(SEARCH_INDEX_PORT);
      await index.upsert([
        {
          id: 'c-fin',
          tenantId: 'tenant-a',
          kind: 'chunk',
          sourceId: 'src-fin',
          text: 'quarterly earnings budget forecast',
          allowedScopes: ['sc:finance'],
        },
        {
          id: 'c-pub',
          tenantId: 'tenant-a',
          kind: 'chunk',
          sourceId: 'src-pub',
          text: 'quarterly engineering roadmap',
        },
        {
          id: 'c-other',
          tenantId: 'tenant-b',
          kind: 'chunk',
          sourceId: 'src-x',
          text: 'quarterly tenant b earnings',
        },
      ]);

      const aliceItems = await h.kernel.runContextPipeline(
        POINT_RETRIEVAL_SEARCH,
        aliceCtx,
        { query: 'quarterly' },
        []
      );
      assert.deepEqual(aliceItems.map((i) => i.id).sort(), ['c-fin', 'c-pub']);
      assert.ok(aliceItems.every((i) => i.tainted === true));

      const bobItems = await h.kernel.runContextPipeline(
        POINT_RETRIEVAL_SEARCH,
        bobCtx,
        { query: 'quarterly' },
        []
      );
      assert.deepEqual(
        bobItems.map((i) => i.id),
        ['c-pub']
      );

      // Revoking Alice stops her results completely
      scopes.revoke('tenant-a', 'sc:finance');
      const revokedAlice = await h.kernel.runContextPipeline(
        POINT_RETRIEVAL_SEARCH,
        aliceCtx,
        { query: 'quarterly' },
        []
      );
      assert.equal(revokedAlice.length, 0);

      // Source deleted event purges index entries
      await h.store.commit({
        tenantId: 'tenant-a',
        events: [
          {
            type: EVENT_SOURCE_CHANGED,
            source: 'test',
            traceId: adminCtx.traceId,
            payload: { sourceId: 'src-pub', action: 'deleted', version: '2' },
          },
        ],
      });
      await h.kernel.drainEvents('tenant-a');
      const bobAfterDelete = await h.kernel.runContextPipeline(
        POINT_RETRIEVAL_SEARCH,
        bobCtx,
        { query: 'quarterly' },
        []
      );
      assert.equal(bobAfterDelete.length, 0);
    } finally {
      await h.stop();
    }
  });
});
