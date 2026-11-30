import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  bootKernel,
  CODE_KIT_MIGRATION_MISSING,
  CODE_KIT_SCHEMA_DOWNGRADE_FORBIDDEN,
  type BoundEngineEntry,
} from '@neusym/kernel';
import type { KitDefinition, PortContract, ProfileManifest, RuntimeContext } from '@neusym/sdk';
import inprocBusEngine from '@neusym/engine-bus-inproc';
import memoryStoreEngine from '@neusym/engine-store-memory';
import { FakeClock, SeqIdGenerator } from '../src/index.js';

const PROFILE: ProfileManifest = {
  id: 'test',
  version: '0.1.0',
  description: 'Migrations test profile',
  bindings: {},
};

const CATALOG_V1_CONTRACT: PortContract = {
  port: 'catalog@1',
  kind: 'kit',
  description: 'Legacy catalog v1 port',
};
const CATALOG_V2_CONTRACT: PortContract = {
  port: 'catalog@2',
  kind: 'kit',
  description: 'Upgraded catalog v2 port',
};

describe('WP 5.1: Kit Data Schema Migrations & Multi-Version Contract Adapters', () => {
  it('runs sequential fenced migrations v1 -> v2 -> v3 before start(), exposes @1 + @2 via contractAdapters, and blocks downgrades or missing steps', async () => {
    const clock = new FakeClock();
    const ids = new SeqIdGenerator();
    const sharedStore = await memoryStoreEngine.create(
      { clock, ids, secrets: {}, requireEngine: () => undefined as never, getEngine: () => undefined },
      {}
    );
    const makeBus = () =>
      inprocBusEngine.create(
        { clock, ids, secrets: {}, requireEngine: () => sharedStore as never, getEngine: () => sharedStore as never },
        {}
      );

    const kitV1: KitDefinition = {
      manifest: {
        id: 'catalog',
        version: '0.1.0',
        dataSchemaVersion: 1,
        needs: { minLevel: 'review' },
        provides: ['catalog@1'],
        requires: [],
        optional: [],
        owns: ['catalog_item'],
        collections: [{ name: 'catalog_items', indexes: [{ name: 'by_tenant', fields: ['tenantId'] }] }],
        runs: [],
        contributes: [],
        events: { publishes: [], listens: [] },
        configSchema: { type: 'object', additionalProperties: false, properties: {} },
      },
      contracts: { ports: [CATALOG_V1_CONTRACT] },
      create: (handles) => ({
        ports: {
          'catalog@1': {
            putV1: async (ctx: RuntimeContext, id: string, title: string) => {
              await handles.storeFor(ctx).commit({
                writes: [{ kind: 'put', collection: 'catalog_items', id, data: { tenantId: ctx.tenantId, title } }],
              });
            },
          },
        },
      }),
    };

    const k1 = await bootKernel({
      level: 'review',
      profile: PROFILE,
      kits: [kitV1],
      engines: new Map<string, BoundEngineEntry>([
        ['store', { manifest: memoryStoreEngine.manifest, instance: sharedStore }],
        ['bus', { manifest: inprocBusEngine.manifest, instance: await makeBus() }],
      ]),
      clock,
      ids,
      levelRules: [],
      migrationTenants: ['t-mig'],
    });
    const ctx1 = k1.createContext({ tenantId: 't-mig', actorId: 'op-1' });
    await (k1.requirePort<{ putV1(c: RuntimeContext, id: string, t: string): Promise<void> }>('catalog@1')).putV1(
      ctx1,
      'item-1',
      'Legacy Widget'
    );
    await k1.stop();

    let sawMigratedInStart = false;
    const kitV3: KitDefinition = {
      manifest: {
        id: 'catalog',
        version: '0.3.0',
        dataSchemaVersion: 3,
        needs: { minLevel: 'review' },
        provides: ['catalog@2', 'catalog@1'],
        requires: [],
        optional: [],
        owns: ['catalog_item'],
        collections: [{ name: 'catalog_items', indexes: [{ name: 'by_tenant', fields: ['tenantId'] }] }],
        runs: [],
        contributes: [],
        events: { publishes: [], listens: [] },
        configSchema: { type: 'object', additionalProperties: false, properties: {} },
      },
      contracts: { ports: [CATALOG_V1_CONTRACT, CATALOG_V2_CONTRACT] },
      migrations: [
        {
          fromVersion: 1,
          toVersion: 2,
          description: 'Rename title -> displayName',
          async migrate(store, ctx) {
            const docs = await store.query<Record<string, unknown>>('catalog_items', {
              index: 'by_tenant',
              values: [ctx.tenantId],
            });
            await store.commit({
              writes: docs.map((d) => ({
                kind: 'put' as const,
                collection: 'catalog_items',
                id: d.id,
                data: { tenantId: ctx.tenantId, displayName: d.data.title },
                expectedVersion: d.version,
              })),
            });
          },
        },
        {
          fromVersion: 2,
          toVersion: 3,
          description: 'Stamp schemaTag v3',
          async migrate(store, ctx) {
            const docs = await store.query<Record<string, unknown>>('catalog_items', {
              index: 'by_tenant',
              values: [ctx.tenantId],
            });
            await store.commit({
              writes: docs.map((d) => ({
                kind: 'put' as const,
                collection: 'catalog_items',
                id: d.id,
                data: { ...d.data, schemaTag: 'v3' },
                expectedVersion: d.version,
              })),
            });
          },
        },
      ],
      contractAdapters: [
        {
          legacyPort: 'catalog@1',
          targetPort: 'catalog@2',
          adapt: (v2: unknown) => {
            const typed = v2 as { getV2(ctx: RuntimeContext, id: string): Promise<{ displayName: string }> };
            return {
              getLegacyTitle: async (ctx: RuntimeContext, id: string) => (await typed.getV2(ctx, id)).displayName,
            };
          },
        },
      ],
      create: (handles) => ({
        ports: {
          'catalog@2': {
            getV2: async (ctx: RuntimeContext, id: string) => {
              const doc = await handles.storeFor(ctx).get<{ displayName: string; schemaTag: string }>('catalog_items', id);
              return doc!.data;
            },
          },
        },
        async start() {
          const rawDoc = await sharedStore.get<Record<string, unknown>>('t-mig', 'catalog_items', 'item-1');
          sawMigratedInStart = rawDoc?.data.schemaTag === 'v3' && rawDoc?.data.displayName === 'Legacy Widget';
        },
      }),
    };

    const k3 = await bootKernel({
      level: 'review',
      profile: PROFILE,
      kits: [kitV3],
      engines: new Map<string, BoundEngineEntry>([
        ['store', { manifest: memoryStoreEngine.manifest, instance: sharedStore }],
        ['bus', { manifest: inprocBusEngine.manifest, instance: await makeBus() }],
      ]),
      clock,
      ids,
      levelRules: [],
      migrationTenants: ['t-mig'],
    });
    assert.equal(sawMigratedInStart, true, 'Migrations must complete before kit start() runs');
    const ctx3 = k3.createContext({ tenantId: 't-mig', actorId: 'op-1' });
    const v2 = await (k3.requirePort<{ getV2(c: RuntimeContext, id: string): Promise<{ displayName: string; schemaTag: string }> }>('catalog@2')).getV2(ctx3, 'item-1');
    assert.deepEqual(v2, { tenantId: 't-mig', displayName: 'Legacy Widget', schemaTag: 'v3' });
    const legacyTitle = await (k3.requirePort<{ getLegacyTitle(c: RuntimeContext, id: string): Promise<string> }>('catalog@1')).getLegacyTitle(ctx3, 'item-1');
    assert.equal(legacyTitle, 'Legacy Widget');
    await k3.stop();

    await assert.rejects(
      bootKernel({
        level: 'review',
        profile: PROFILE,
        kits: [kitV1],
        engines: new Map<string, BoundEngineEntry>([
          ['store', { manifest: memoryStoreEngine.manifest, instance: sharedStore }],
          ['bus', { manifest: inprocBusEngine.manifest, instance: await makeBus() }],
        ]),
        clock,
        ids,
        levelRules: [],
        migrationTenants: ['t-mig'],
      }),
      (err: unknown) => (err as { code?: unknown }).code === CODE_KIT_SCHEMA_DOWNGRADE_FORBIDDEN
    );

    const kitV5Missing: KitDefinition = {
      ...kitV3,
      manifest: { ...kitV3.manifest, dataSchemaVersion: 5 },
    };
    await assert.rejects(
      bootKernel({
        level: 'review',
        profile: PROFILE,
        kits: [kitV5Missing],
        engines: new Map<string, BoundEngineEntry>([
          ['store', { manifest: memoryStoreEngine.manifest, instance: sharedStore }],
          ['bus', { manifest: inprocBusEngine.manifest, instance: await makeBus() }],
        ]),
        clock,
        ids,
        levelRules: [],
        migrationTenants: ['t-mig'],
      }),
      (err: unknown) => (err as { code?: unknown }).code === CODE_KIT_MIGRATION_MISSING
    );
  });
});
