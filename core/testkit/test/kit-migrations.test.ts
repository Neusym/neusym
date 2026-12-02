import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  bootKernel,
  Kernel,
  CODE_KIT_MIGRATION_FENCE_CONFLICT,
  CODE_KIT_MIGRATION_MISSING,
  CODE_KIT_SCHEMA_DOWNGRADE_FORBIDDEN,
  KIT_SCHEMA_VERSIONS_COLLECTION,
  KIT_SCHEMA_VERSIONS_SPEC,
  runKitMigrationsForTenant,
  type BoundDriverEntry,
} from '@neusym/kernel';
import {
  EMPTY_CONFIG_SCHEMA,
  type KitDefinition,
  type KitManifest,
  type KitMigration,
  type PortContract,
  type ProfileManifest,
  type RuntimeContext,
  type TenantCommitRequest,
} from '@neusym/sdk';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryStoreDriver, { createMemoryStore } from '@neusym/driver-store-memory';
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

describe('Kit Data Schema Migrations & Multi-Version Contract Adapters', () => {
  it('runs sequential fenced migrations v1 -> v2 -> v3 before start(), exposes @1 + @2 via contractAdapters, and blocks downgrades or missing steps', async () => {
    const clock = new FakeClock();
    const ids = new SeqIdGenerator();
    const sharedStore = await memoryStoreDriver.create(
      { clock, ids, secrets: {}, requireDriver: () => undefined as never, getDriver: () => undefined },
      {}
    );
    const makeBus = () =>
      inprocBusDriver.create(
        { clock, ids, secrets: {}, requireDriver: () => sharedStore as never, getDriver: () => sharedStore as never },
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
      drivers: new Map<string, BoundDriverEntry>([
        ['store', { manifest: memoryStoreDriver.manifest, instance: sharedStore }],
        ['bus', { manifest: inprocBusDriver.manifest, instance: await makeBus() }],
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
      drivers: new Map<string, BoundDriverEntry>([
        ['store', { manifest: memoryStoreDriver.manifest, instance: sharedStore }],
        ['bus', { manifest: inprocBusDriver.manifest, instance: await makeBus() }],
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
        drivers: new Map<string, BoundDriverEntry>([
          ['store', { manifest: memoryStoreDriver.manifest, instance: sharedStore }],
          ['bus', { manifest: inprocBusDriver.manifest, instance: await makeBus() }],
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
        drivers: new Map<string, BoundDriverEntry>([
          ['store', { manifest: memoryStoreDriver.manifest, instance: sharedStore }],
          ['bus', { manifest: inprocBusDriver.manifest, instance: await makeBus() }],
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

describe('runKitMigrationsForTenant: steps run under the migration fence', () => {
  const ITEMS = 'catalog_items';

  function setup() {
    const clock = new FakeClock();
    const ids = new SeqIdGenerator();
    const store = createMemoryStore({ clock, ids });
    store.registerCollections([KIT_SCHEMA_VERSIONS_SPEC, { name: ITEMS, indexes: [] }]);
    const ctx = {
      tenantId: 't1',
      traceId: 'tr-mig',
      mode: 'live',
      level: 'review',
      nowMs: () => clock.nowMs(),
      nowIso: () => clock.nowIso(),
      nextId: (prefix?: string) => ids.next(prefix),
    } as RuntimeContext;
    return { store, makeContext: () => ctx };
  }

  function catalog(dataSchemaVersion: number): KitManifest {
    return {
      id: 'catalog',
      version: '0.1.0',
      dataSchemaVersion,
      needs: { minLevel: 'review' },
      provides: [],
      requires: [],
      optional: [],
      owns: [],
      collections: [{ name: ITEMS, indexes: [] }],
      runs: [],
      contributes: [],
      events: { publishes: [], listens: [] },
      configSchema: EMPTY_CONFIG_SCHEMA,
    };
  }

  const put = (id: string): TenantCommitRequest => ({ writes: [{ kind: 'put', collection: ITEMS, id, data: { id } }] });

  it('a migrator that lost the fence to a newer one writes nothing more', async () => {
    const { store, makeContext } = setup();
    let wrote = false;
    const migrations: KitMigration[] = [
      {
        fromVersion: 1,
        toVersion: 2,
        async migrate(kitStore) {
          await kitStore.commit(put('before'));
          // Another process starts the same migration and takes the fence.
          await store.acquireFence('t1', '__kit_migration:catalog');
          await kitStore.commit(put('after'));
          wrote = true;
        },
      },
    ];
    await assert.rejects(
      runKitMigrationsForTenant({ store, tenantId: 't1', manifest: catalog(2), migrations, makeContext }),
      { code: 'FENCE_STALE' }
    );
    assert.equal(wrote, false);
    assert.ok(await store.get('t1', ITEMS, 'before'));
    assert.equal(await store.get('t1', ITEMS, 'after'), undefined);
    assert.equal(await store.get('t1', KIT_SCHEMA_VERSIONS_COLLECTION, 'catalog'), undefined);
  });

  it('stamps the version after each step, so a chain that failed part-way resumes after the last step that finished', async () => {
    const { store, makeContext } = setup();
    const ran: string[] = [];
    let failThird = true;
    const migrations: KitMigration[] = [
      {
        fromVersion: 1,
        toVersion: 2,
        async migrate(kitStore) {
          ran.push('1->2');
          await kitStore.commit(put('v2'));
        },
      },
      {
        fromVersion: 2,
        toVersion: 3,
        async migrate(kitStore) {
          ran.push('2->3');
          if (failThird) throw new Error('2->3 failed');
          await kitStore.commit(put('v3'));
        },
      },
    ];
    const run = () => runKitMigrationsForTenant({ store, tenantId: 't1', manifest: catalog(3), migrations, makeContext });
    await assert.rejects(run(), /2->3 failed/);
    const stamped = await store.get<{ version: number }>('t1', KIT_SCHEMA_VERSIONS_COLLECTION, 'catalog');
    assert.equal(stamped?.data.version, 2, 'the step that finished is recorded');

    failThird = false;
    const report = await run();
    assert.deepEqual(ran, ['1->2', '2->3', '2->3'], '1->2 never runs twice');
    assert.deepEqual([report?.fromVersion, report?.steps.map((st) => st.toVersion), report?.applied], [2, [3], true]);
    const done = await store.get<{ version: number }>('t1', KIT_SCHEMA_VERSIONS_COLLECTION, 'catalog');
    assert.equal(done?.data.version, 3);
    assert.equal((await run())?.applied, false, 'nothing left to do');
  });

  it('a migrator that lost the fence to one that finished reports nothing applied', async () => {
    const { store, makeContext } = setup();
    const migrations: KitMigration[] = [
      {
        fromVersion: 1,
        toVersion: 2,
        async migrate(kitStore) {
          // Another process takes the fence and finishes the migration first.
          const epoch = await store.acquireFence('t1', '__kit_migration:catalog');
          await store.commit({
            tenantId: 't1',
            fence: { scope: '__kit_migration:catalog', epoch },
            writes: [{ kind: 'put', collection: KIT_SCHEMA_VERSIONS_COLLECTION, id: 'catalog', data: { kitId: 'catalog', version: 2 } }],
          });
          await kitStore.commit(put('late'));
        },
      },
    ];
    const report = await runKitMigrationsForTenant({ store, tenantId: 't1', manifest: catalog(2), migrations, makeContext });
    assert.deepEqual([report?.applied, report?.steps.length], [false, 0]);
    assert.equal(await store.get('t1', ITEMS, 'late'), undefined);
  });

  it('refuses a step commit that names a fence of its own, which would replace the migration fence', async () => {
    const { store, makeContext } = setup();
    const migrations: KitMigration[] = [
      {
        fromVersion: 1,
        toVersion: 2,
        async migrate(kitStore) {
          const epoch = await kitStore.acquireFence('mine');
          await kitStore.commit({ ...put('x'), fence: { scope: 'mine', epoch } });
        },
      },
    ];
    await assert.rejects(
      runKitMigrationsForTenant({ store, tenantId: 't1', manifest: catalog(2), migrations, makeContext }),
      { code: CODE_KIT_MIGRATION_FENCE_CONFLICT }
    );
    assert.equal(await store.get('t1', ITEMS, 'x'), undefined);
  });
});

describe('kernel.migrateTenant: bringing a tenant the boot did not migrate up to date', () => {
  async function bootCatalog(migrate: KitMigration['migrate']) {
    const clock = new FakeClock();
    const ids = new SeqIdGenerator();
    const store = createMemoryStore({ clock, ids });
    const bus = await inprocBusDriver.create(
      { clock, ids, secrets: {}, requireDriver: () => store as never, getDriver: () => store as never },
      {}
    );
    const kit: KitDefinition = {
      manifest: {
        id: 'catalog',
        version: '0.2.0',
        dataSchemaVersion: 2,
        needs: { minLevel: 'review' },
        provides: [],
        requires: [],
        optional: [],
        owns: [],
        collections: [{ name: 'catalog_items', indexes: [] }],
        runs: [],
        contributes: [],
        events: { publishes: [], listens: [] },
        configSchema: EMPTY_CONFIG_SCHEMA,
      },
      migrations: [{ fromVersion: 1, toVersion: 2, migrate }],
      create: () => ({}),
    };
    const kernel = new Kernel({
      level: 'review',
      profile: PROFILE,
      kits: [kit],
      drivers: new Map<string, BoundDriverEntry>([
        ['store', { manifest: memoryStoreDriver.manifest, instance: store }],
        ['bus', { manifest: inprocBusDriver.manifest, instance: bus }],
      ]),
      clock,
      ids,
      levelRules: [],
      migrationTenants: [],
    });
    return { kernel, store };
  }

  it('runs once for callers that ask at the same time, and is refused before boot and once stopping', async () => {
    let runs = 0;
    const { kernel, store } = await bootCatalog(async (kitStore) => {
      runs++;
      await new Promise((resolve) => setImmediate(resolve));
      await kitStore.commit({ writes: [{ kind: 'put', collection: 'catalog_items', id: `run-${runs}`, data: {} }] });
    });
    await assert.rejects(kernel.migrateTenant('t-new'), { code: 'KERNEL_NOT_BOOTED' });
    await kernel.boot();
    try {
      // Two requests of a tenant the host just met, each onboarding it.
      const [first, second] = await Promise.all([kernel.migrateTenant('t-new'), kernel.migrateTenant('t-new')]);
      assert.equal(runs, 1);
      assert.deepEqual([first[0]?.applied, second[0]?.applied], [true, false]);
      const stamped = await store.get<{ version: number }>('t-new', KIT_SCHEMA_VERSIONS_COLLECTION, 'catalog');
      assert.equal(stamped?.data.version, 2);
      await assert.rejects(kernel.migrateTenant(' '), { code: 'TENANT_REQUIRED' });
    } finally {
      await kernel.stop();
    }
    await assert.rejects(kernel.migrateTenant('t-other'), { code: 'KERNEL_STOPPED' });
  });

  it('stop() waits for a migration in flight before it closes the store', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { kernel, store } = await bootCatalog(async (kitStore) => {
      await gate;
      await kitStore.commit({ writes: [{ kind: 'put', collection: 'catalog_items', id: 'late', data: {} }] });
    });
    await kernel.boot();
    const migration = kernel.migrateTenant('t-slow');
    let stopped = false;
    const stopping = kernel.stop().then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(stopped, false, 'the store stays open while the migration runs');
    release();
    assert.equal((await migration)[0]?.applied, true);
    await stopping;
    assert.equal(stopped, true);
    assert.ok(await store.get('t-slow', 'catalog_items', 'late'));
  });
});
