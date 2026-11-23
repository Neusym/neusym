import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { INDEX_PORT, type IndexEngine } from '@nsym/contract-index';
import {
  EVENT_SOURCE_CHANGED,
  INGESTION_PORT,
  buildIngestionContractCases,
  type IngestionPort,
  type SourceChangedPayload,
} from '@nsym/contract-ingestion';
import { SCOPES_PORT, type ScopesPort } from '@nsym/contract-scopes';
import inprocBusEngine from '@nsym/engine-bus-inproc';
import memoryIndexEngine from '@nsym/engine-index-memory';
import memoryStoreEngine from '@nsym/engine-store-memory';
import type { EngineDefinition } from '@nsym/sdk';
import { bootKitInIsolation } from '@nsym/testkit';
import ingestionKit from '../src/index.js';

const engines = (): Map<string, EngineDefinition> =>
  new Map<string, EngineDefinition>([
    ['store', memoryStoreEngine],
    ['bus', inprocBusEngine],
    ['index', memoryIndexEngine],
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

describe('@nsym/kit-ingestion (standalone isolation)', () => {
  for (const tc of buildIngestionContractCases(async () => {
    const h = await bootKitInIsolation(ingestionKit, {
      level: 'review',
      engineDefinitions: engines(),
      stubPorts: { [SCOPES_PORT]: permissiveScopesStub() },
    });
    const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
    const ingestion = h.kernel.requirePort<IngestionPort>(INGESTION_PORT);
    return { ingestion, ctx, cleanup: () => h.stop() };
  })) {
    it(tc.name, async () => {
      await tc.run();
    });
  }

  it('chunks large documents, replaces stale index entries on update, clears on delete, and emits source.changed', async () => {
    const h = await bootKitInIsolation(ingestionKit, {
      level: 'review',
      engineDefinitions: engines(),
      kitConfig: { defaultChunkSize: 64, defaultChunkOverlap: 16 },
      stubPorts: { [SCOPES_PORT]: permissiveScopesStub() },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
      const ingestion = h.kernel.requirePort<IngestionPort>(INGESTION_PORT);
      const index = h.kernel.requirePort<IndexEngine>(INDEX_PORT);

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
