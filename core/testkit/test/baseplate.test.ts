import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { EXECUTOR_POINTS } from '@neusym/contract-executor';
import { TASKS_POINTS } from '@neusym/contract-tasks';
import { TOOLS_POINTS } from '@neusym/contract-tools';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryStoreDriver from '@neusym/driver-store-memory';
import { CompositionError, createSystemStoreView, Kernel } from '@neusym/kernel';
import { instantiateDriversFromProfile } from '@neusym/loader';
import {
  EMPTY_CONFIG_SCHEMA,
  EVENT_GUARD_REFUSED,
  EVENT_OPERATOR_ACTED,
  KERNEL_EVENT_SOURCE,
  type DriverDefinition,
  type EventContract,
  type ExtensionPointContract,
  type GuardRefusedPayload,
  type GuardVote,
  type KitDefinition,
  type KitManifest,
  type ProfileManifest,
  type RuntimeContext,
  type RuntimeHandles,
  type StoredEvent,
  type StoreError,
  type TenantStoreView,
} from '@neusym/sdk';
import { createBaseplateHarness, FakeClock, FaultInjector, SeqIdGenerator } from '../src/index.js';

function baseDriverDefinitions(): Map<string, DriverDefinition> {
  return new Map<string, DriverDefinition>([
    ['store', memoryStoreDriver],
    ['bus', inprocBusDriver],
  ]);
}

const EXTRA_POINTS: readonly ExtensionPointContract[] = [
  ...EXECUTOR_POINTS,
  ...TOOLS_POINTS,
  ...TASKS_POINTS,
  { point: 'thing.check', phases: { guard: ['first', 'second'] } },
  { point: 'thing.count', phases: { guard: ['count'] } },
];

const EXTRA_EVENTS: readonly EventContract[] = [
  { type: 'slot.reserved' },
  { type: 'work.done' },
  { type: 'thing.made' },
];

function testManifest(overrides: Partial<KitManifest> & { id: string }): KitManifest {
  return {
    version: '0.1.0',
    needs: { minLevel: 'review' },
    provides: [],
    requires: [],
    optional: [],
    owns: [],
    collections: [],
    runs: [],
    contributes: [],
    events: { publishes: [], listens: [] },
    configSchema: EMPTY_CONFIG_SCHEMA,
    ...overrides,
  };
}

async function bootTestUnit(
  kits: readonly KitDefinition[],
  extra: Partial<Parameters<typeof createBaseplateHarness>[0]> = {}
) {
  const clock = extra.clock ?? new FakeClock();
  const ids = extra.ids ?? new SeqIdGenerator();
  const harness = await createBaseplateHarness({
    level: extra.level ?? 'review',
    driverDefinitions: baseDriverDefinitions(),
    clock,
    ids,
    kits,
    contracts: { points: EXTRA_POINTS, events: EXTRA_EVENTS },
    levelRules: [],
    ...extra,
  });
  return { harness, store: harness.store };
}

describe('M0 Baseplate integration (@neusym/kernel + @neusym/testkit + driver loader)', () => {
  it('binds store access and runners to kernel-issued contexts: no forged context, no swapped tenant', async () => {
    let captured: RuntimeHandles | undefined;
    const kit: KitDefinition = {
      manifest: testManifest({
        id: 'holder',
        runs: ['thing.check'],
        collections: [{ name: 'held_things', indexes: [{ name: 'by_kind', fields: ['kind'] }] }],
      }),
      create(handles) {
        captured = handles;
        return {};
      },
    };
    const { harness } = await bootTestUnit([kit]);
    const handles = captured!;
    const t1 = harness.kernel.createContext({ tenantId: 't1' });

    // An issued context and copies of it that keep its tenant work.
    await handles.storeFor(t1).commit({
      writes: [{ kind: 'put', collection: 'held_things', id: 'a', data: { kind: 'x' } }],
    });
    assert.equal((await handles.storeFor({ ...t1, runId: 'r1' }).get('held_things', 'a'))?.data.kind, 'x');

    const expectCode = async (fn: () => Promise<unknown>, code: string): Promise<void> => {
      await assert.rejects(fn, (err: unknown) => (err as StoreError).code === code);
    };
    // A copy that names another tenant is refused, for the store and for every runner.
    const swapped = { ...t1, tenantId: 't2' };
    await expectCode(async () => handles.storeFor(swapped), 'CONTEXT_TENANT_MISMATCH');
    await expectCode(() => handles.runGuards('thing.check', swapped, {}), 'CONTEXT_TENANT_MISMATCH');
    // A hand-made context, however complete, is refused.
    const forged = {
      tenantId: 't2',
      traceId: 'tr-x',
      mode: 'live' as const,
      level: 'review' as const,
      nowMs: () => 0,
      nowIso: () => '',
      nextId: () => 'x',
    };
    await expectCode(async () => handles.storeFor(forged), 'CONTEXT_NOT_ISSUED');
    await expectCode(() => handles.runContextPipeline('thing.check', forged, {}), 'CONTEXT_NOT_ISSUED');
    // A context issued by another kernel is not this kernel's either.
    const other = await bootTestUnit([]);
    await expectCode(
      async () => handles.storeFor(other.harness.kernel.createContext({ tenantId: 't1' })),
      'CONTEXT_NOT_ISSUED'
    );
    await other.harness.stop();
    await harness.stop();
  });

  it('records an operator act as the kernel\'s own event, with the operator as its actor, and no kit can publish one', async () => {
    let captured: RuntimeHandles | undefined;
    const kit: KitDefinition = {
      manifest: testManifest({ id: 'holder' }),
      create(handles) {
        captured = handles;
        return {};
      },
    };
    const { harness, store } = await bootTestUnit([kit]);
    const ctx = harness.kernel.createContext({ tenantId: 't1', actorId: 'ops-1' });
    const recorded = await harness.kernel.recordOperatorAct(ctx, {
      action: ' seeds.apply ',
      subjects: [{ ref: 'agent-def:writer', outcome: 'applied', ids: ['writer@v2'] }],
      reason: 'the header was fixed',
    });
    const logged = await store.readEvents({ tenantId: 't1' });
    assert.deepEqual(
      logged.map((e) => [e.type, e.source, e.actorId, e.seq]),
      [[EVENT_OPERATOR_ACTED, KERNEL_EVENT_SOURCE, 'ops-1', recorded.seq]]
    );
    assert.deepEqual(logged[0]?.payload, {
      action: 'seeds.apply',
      subjects: [{ ref: 'agent-def:writer', outcome: 'applied', ids: ['writer@v2'] }],
      reason: 'the header was fixed',
    });
    await assert.rejects(
      harness.kernel.recordOperatorAct(ctx, { action: '', subjects: [] }),
      /action must be a non-empty string/
    );
    // Only the kernel publishes it: a kit's commit of one is refused.
    await assert.rejects(
      captured!.storeFor(ctx).commit({
        events: [{ type: EVENT_OPERATOR_ACTED, source: 'holder', traceId: ctx.traceId, payload: {} }],
      }),
      (err: unknown) => (err as StoreError).code === 'EVENT_RESERVED'
    );
    await harness.stop();
  });

  it('empty workspace gate: denies all actions including writes unconditionally', async () => {
    const harness = await createBaseplateHarness({
      level: 'empty',
      driverDefinitions: baseDriverDefinitions(),
    });
    assert.equal(harness.kernel.level, 'empty');

    const ctx = harness.kernel.createContext({ tenantId: 't1' });
    const readRes = await harness.kernel.authorizeAction(ctx, {
      toolName: 'read_doc',
      effect: 'read',
      args: {},
    });
    assert.equal(readRes.decision, 'deny');
    assert.equal(readRes.code, 'LEVEL_CEILING_DENIED');

    const writeRes = await harness.kernel.authorizeAction(ctx, {
      toolName: 'mutate_external',
      effect: 'execute',
      args: {},
    });
    assert.equal(writeRes.decision, 'deny');
    assert.equal(writeRes.code, 'LEVEL_CEILING_DENIED');

    await harness.stop();
  });

  it('2-phase guard voting: Phase 1 is strictly read-only and Phase 2 commits atomically ONLY on allow', async () => {
    let mode: 'allow' | 'deny' | 'approval' | 'abstain' | 'illegal-write' = 'allow';

    const runnerKit: KitDefinition = {
      manifest: testManifest({ id: 'runner', runs: ['action.authorize', 'task.complete'] }),
      create: () => ({}),
    };

    const reserverKit: KitDefinition = {
      manifest: testManifest({
        id: 'reserver',
        owns: ['reservation'],
        collections: [{ name: 'reservations', indexes: [{ name: 'by_key', fields: ['key'] }] }],
        contributes: [{ point: 'action.authorize', kind: 'guard', stage: 'reserve-slot', phase: 'budget' }],
        events: { publishes: ['slot.reserved'], listens: [] },
      }),
      create() {
        return {
          guards: {
            'reserve-slot': async ({ ctx, store: roStore }, input: { toolName: string }) => {
              if (mode === 'illegal-write') {
                await (roStore as unknown as TenantStoreView).commit({
                  writes: [{ kind: 'put', collection: 'reservations', id: 'bad', data: { key: 'bad' } }],
                });
              }
              return {
                decision: 'abstain',
                commitWrites: [
                  {
                    kind: 'put',
                    collection: 'reservations',
                    id: ctx.nextId('res'),
                    data: { key: input.toolName },
                  },
                ],
                commitEvents: [
                  {
                    type: 'slot.reserved',
                    source: 'reserver',
                    traceId: ctx.traceId,
                    payload: { tool: input.toolName },
                  },
                ],
              };
            },
          },
        };
      },
    };

    const gateKit: KitDefinition = {
      manifest: testManifest({
        id: 'exec-authority',
        needs: { minLevel: 'execute' },
        authorityFor: ['task.complete', 'action.authorize'],
        contributes: [
          { point: 'action.authorize', kind: 'guard', stage: 'allow-exec', phase: 'authority' },
          { point: 'task.complete', kind: 'guard', stage: 'allow-complete', phase: 'authority' },
        ],
      }),
      create() {
        return {
          guards: {
            'allow-exec': () => {
              if (mode === 'deny') return { decision: 'deny', code: 'REVOKED', reason: 'grant revoked' };
              if (mode === 'approval') return { decision: 'require_approval', reason: 'needs human' };
              if (mode === 'abstain') return { decision: 'abstain' };
              return { decision: 'allow' };
            },
            'allow-complete': () => ({ decision: 'allow' }),
          },
        };
      },
    };

    const { harness, store } = await bootTestUnit([runnerKit, reserverKit, gateKit], { level: 'execute' });
    const ctx = harness.kernel.createContext({ tenantId: 't1' });
    const proposal = { toolName: 'send_invoice', effect: 'execute' as const, args: {} };

    mode = 'deny';
    const d1 = await harness.kernel.authorizeAction(ctx, proposal);
    assert.equal(d1.decision, 'deny');
    assert.equal(d1.committed, false);
    assert.equal((await store.query('t1', 'reservations', { index: 'by_key', values: ['send_invoice'] })).length, 0);

    mode = 'approval';
    const d2 = await harness.kernel.authorizeAction(ctx, proposal);
    assert.equal(d2.decision, 'require_approval');
    assert.equal(d2.committed, false);
    assert.equal((await store.query('t1', 'reservations', { index: 'by_key', values: ['send_invoice'] })).length, 0);

    mode = 'abstain';
    const d3 = await harness.kernel.authorizeAction(ctx, proposal);
    assert.equal(d3.decision, 'deny');
    assert.equal(d3.code, 'AUTHORITY_DID_NOT_ALLOW');
    assert.equal(d3.committed, false);

    mode = 'illegal-write';
    const d4 = await harness.kernel.authorizeAction(ctx, proposal);
    assert.equal(d4.decision, 'deny');
    assert.equal(d4.code, 'GUARD_ERROR');
    assert.equal(d4.committed, false);
    assert.equal(await store.get('t1', 'reservations', 'bad'), undefined);

    mode = 'allow';
    const d5 = await harness.kernel.authorizeAction(ctx, proposal);
    assert.equal(d5.decision, 'allow');
    assert.equal(d5.committed, true);
    assert.equal((await store.query('t1', 'reservations', { index: 'by_key', values: ['send_invoice'] })).length, 1);
    // Phase 2 committed the guard's event once, on allow. Every refusal before it is on the log as
    // the kernel's own `guard.refused`, saying who decided it, without the guard's reason text.
    const logged = await store.readEvents({ tenantId: 't1' });
    assert.deepEqual(
      logged.filter((e) => e.source !== KERNEL_EVENT_SOURCE).map((e) => e.type),
      ['slot.reserved']
    );
    assert.deepEqual(
      logged
        .filter((e) => e.type === EVENT_GUARD_REFUSED && e.source === KERNEL_EVENT_SOURCE)
        .map((e) => {
          const p = e.payload as GuardRefusedPayload;
          return [p.point, p.decision, p.code, p.decidedBy, p.toolName, p.effect];
        }),
      [
        ['action.authorize', 'deny', 'REVOKED', 'exec-authority:allow-exec', 'send_invoice', 'execute'],
        ['action.authorize', 'require_approval', 'APPROVAL_REQUIRED', 'exec-authority:allow-exec', 'send_invoice', 'execute'],
        ['action.authorize', 'deny', 'AUTHORITY_DID_NOT_ALLOW', 'exec-authority', 'send_invoice', 'execute'],
        ['action.authorize', 'deny', 'GUARD_ERROR', 'reserver:reserve-slot', 'send_invoice', 'execute'],
      ]
    );
    assert.ok(!JSON.stringify(logged).includes('grant revoked'), 'guard reasons stay off the event log');

    await harness.stop();
  });

  it('runs intercepts, collect -> filter context pipeline, systemStore grants, and bus delivery', async () => {
    const receivedEvents: StoredEvent[] = [];
    let regularHadSystemStore: boolean | undefined;
    let grantedHadSystemStore: boolean | undefined;

    const runnerKit: KitDefinition = {
      manifest: testManifest({ id: 'runner', runs: ['context.build', 'action.execute'] }),
      create: () => ({}),
    };

    const collectorKit: KitDefinition = {
      manifest: testManifest({
        id: 'collector',
        contributes: [
          { point: 'context.build', kind: 'collect', stage: 'gather-docs', phase: 'goal' },
          { point: 'action.execute', kind: 'intercept', stage: 'wrap-outer', phase: 'observe' },
        ],
        events: { publishes: ['work.done'], listens: [] },
      }),
      create(handles) {
        regularHadSystemStore = handles.systemStore !== undefined;
        return {
          collectors: {
            'gather-docs': () => [
              { id: 'c1', source: 'ext', tenantId: 't1', kind: 'doc', content: 'tenant1-data' },
              { id: 'c2', source: 'ext', tenantId: 't2', kind: 'doc', content: 'tenant2-leak' },
            ],
          },
          intercepts: {
            'wrap-outer': async (ctx, inp: { n: number }, next) => {
              const out = await next(ctx, { n: inp.n + 1 });
              await handles.storeFor(ctx).commit({
                events: [{ type: 'work.done', source: 'collector', traceId: ctx.traceId, payload: { out } }],
              });
              return `outer(${out})`;
            },
          },
        };
      },
    };

    const filterAndAdminKit: KitDefinition = {
      manifest: testManifest({
        id: 'filter-admin',
        requests: { systemStore: true },
        contributes: [
          { point: 'context.build', kind: 'filter', stage: 'tenant-strip', phase: 'isolate' },
          { point: 'context.build', kind: 'filter', stage: 'taint-mark', phase: 'taint' },
        ],
        events: { publishes: [], listens: ['work.done'] },
      }),
      create(handles) {
        grantedHadSystemStore = handles.systemStore !== undefined;
        return {
          filters: {
            'tenant-strip': (ctx, _input, items) => items.filter((i) => i.tenantId === ctx.tenantId),
            'taint-mark': (_ctx, _input, items) => items.map((i) => ({ ...i, tainted: true })),
          },
          events: {
            'work.done': (ev) => {
              receivedEvents.push(ev);
            },
          },
        };
      },
    };

    const { harness } = await bootTestUnit([runnerKit, collectorKit, filterAndAdminKit], {
      grants: { systemStore: ['filter-admin'] },
    });

    assert.equal(regularHadSystemStore, false);
    assert.equal(grantedHadSystemStore, true);

    const ctx = harness.kernel.createContext({ tenantId: 't1' });
    const filtered = await harness.kernel.runContextPipeline('context.build', ctx, {});
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0]!.id, 'c1');
    assert.equal(filtered[0]!.tainted, true);

    const filterOnly = await harness.kernel.runContextFilters('context.build', ctx, {}, [
      { id: 'only', source: 'tool:x', tenantId: 't1', kind: 'tool_output', content: 'ok' },
      { id: 'other-tenant', source: 'tool:x', tenantId: 't2', kind: 'tool_output', content: 'nope' },
    ]);
    assert.deepEqual(
      filterOnly.map((i) => ({ id: i.id, tainted: i.tainted })),
      [{ id: 'only', tainted: true }]
    );

    const res = await harness.kernel.runIntercepts('action.execute', ctx, { n: 4 }, async (_c, i) => i.n * 10);
    assert.equal(res, 'outer(50)');

    const delivery = await harness.kernel.drainEvents('t1');
    assert.equal(delivery.delivered, 1);
    assert.equal(receivedEvents.length, 1);
    assert.deepEqual(receivedEvents[0]!.payload, { out: 50 });

    assert.equal(
      (await harness.kernel.authorizeAction(ctx, { toolName: 'get_item', effect: 'read', args: {} })).decision,
      'allow'
    );
    assert.equal(
      (await harness.kernel.authorizeAction(ctx, { toolName: 'write_item', effect: 'execute', args: {} })).decision,
      'deny'
    );

    await harness.stop();
  });

  it('Rule 10: automatically enforces store capabilities & Z9 without passing extraRules, and supports FaultInjector', async () => {
    // NO extraRules passed — STORE_CONTRACT is auto-attached by memoryStoreDriver!
    await assert.rejects(
      () =>
        bootTestUnit([
          {
            manifest: testManifest({
              id: 'durable-kit',
              needs: { minLevel: 'review', capabilities: { 'store@1': ['durable'] } },
            }),
            create: () => ({}),
          },
        ]),
      (err: unknown) => err instanceof CompositionError && err.diagnostics.some((d) => d.rule === 'Z4' || d.rule === 'Z9')
    );

    // Z9 index-must-have-fields check also runs automatically without extraRules!
    await assert.rejects(
      () =>
        bootTestUnit([
          {
            manifest: testManifest({
              id: 'bad-index-kit',
              collections: [{ name: 'bad_col', indexes: [{ name: 'empty_idx', fields: [] }] }],
            }),
            create: () => ({}),
          },
        ]),
      (err: unknown) => err instanceof CompositionError && err.diagnostics.some((d) => d.rule === 'Z9')
    );

    const faults = new FaultInjector();
    faults.failOnce('external.call', new Error('TIMEOUT_UNKNOWN'), 1);
    assert.throws(() => faults.check('external.call'), /TIMEOUT_UNKNOWN/);
    assert.doesNotThrow(() => faults.check('external.call'));
    assert.equal(faults.getCallCount('external.call'), 2);
  });

  it('Rule 9: driver loader builds in dependency order, resolves vault secrets, and stops all drivers in reverse order', async () => {
    const lifecycle: string[] = [];

    const mockVault: DriverDefinition = {
      manifest: {
        id: 'vault-mock',
        version: '0.1.0',
        port: 'vault@1',
        profile: 'test',
        network: false,
        capabilities: ['redact'],
        requires: [],
        configSchema: EMPTY_CONFIG_SCHEMA,
        description: 'mock vault',
      },
      create() {
        lifecycle.push('start:vault');
        return {
          lease: async (key: string) => ({ leaseId: 'l1', key, value: `secret(${key})`, expiresAtMs: 999999 }),
          redact: (s: string) => s,
          close: async () => {
            lifecycle.push('close:vault');
          },
        };
      },
    };

    const mockStore: DriverDefinition = {
      manifest: { ...memoryStoreDriver.manifest, id: 'store-mock' },
      contract: memoryStoreDriver.contract,
      create(env) {
        lifecycle.push(`start:store:${env.secrets.dbUrl}`);
        const base = memoryStoreDriver.create(env, {});
        return Object.assign(base, {
          close: async () => {
            lifecycle.push('close:store');
          },
        });
      },
    };

    const mockBus: DriverDefinition = {
      manifest: { ...inprocBusDriver.manifest, id: 'bus-mock' },
      contract: inprocBusDriver.contract,
      create(env) {
        lifecycle.push('start:bus');
        const base = inprocBusDriver.create(env, {});
        return Object.assign(base, {
          close: async () => {
            lifecycle.push('close:bus');
          },
        });
      },
    };

    const mockTelemetry: DriverDefinition = {
      manifest: {
        id: 'telemetry-mock',
        version: '0.1.0',
        port: 'telemetry@1',
        profile: 'test',
        network: false,
        capabilities: ['traces'],
        requires: [],
        configSchema: EMPTY_CONFIG_SCHEMA,
        description: 'mock telemetry',
      },
      create() {
        lifecycle.push('start:telemetry');
        return {
          flush: async () => {
            lifecycle.push('flush:telemetry');
          },
          close: async () => {
            lifecycle.push('close:telemetry');
          },
        };
      },
    };

    const loaded = await instantiateDriversFromProfile({
      profile: {
        id: 'test',
        version: '0.1.0',
        description: 'test',
        bindings: {
          bus: { driver: '@mock/bus', config: {}, secrets: {} },
          store: { driver: '@mock/store', config: {}, secrets: { dbUrl: 'vault:DB_URL' } },
          telemetry: { driver: '@mock/telemetry', config: {}, secrets: {} },
          vault: { driver: '@mock/vault', config: {}, secrets: {} },
        },
      },
      definitions: new Map<string, DriverDefinition>([
        ['bus', mockBus],
        ['store', mockStore],
        ['telemetry', mockTelemetry],
        ['vault', mockVault],
      ]),
      clock: new FakeClock(),
      ids: new SeqIdGenerator(),
    });

    assert.equal(lifecycle[0], 'start:vault');
    assert.ok(lifecycle.indexOf('start:store:secret(DB_URL)') < lifecycle.indexOf('start:bus'));

    const kernel = await createBaseplateHarness({
      level: 'empty',
      drivers: loaded.drivers,
    });
    await kernel.stop();

    // Reverse dependency order: bus closed before store, telemetry flushed & closed, vault closed last
    assert.ok(lifecycle.indexOf('flush:telemetry') < lifecycle.indexOf('close:telemetry'));
    assert.ok(lifecycle.indexOf('close:bus') < lifecycle.indexOf('close:store'));
    assert.equal(lifecycle[lifecycle.length - 1], 'close:vault');
  });
});

describe('Kernel hardening: level gate, manifest confinement, own-collection reads & guard phases', () => {
  it('takes the level ceiling from the kernel plan: a forged ctx.level and a malformed proposal are denied', async () => {
    const { harness } = await bootTestUnit([{ manifest: testManifest({ id: 'k-base' }), create: () => ({}) }]);
    assert.equal(harness.kernel.level, 'review');
    const ctx = harness.kernel.createContext({ tenantId: 't1' });

    const forged = await harness.kernel.authorizeAction(
      { ...ctx, level: 'commit' },
      { toolName: 'pay', effect: 'commit', args: {} }
    );
    assert.equal(forged.decision, 'deny');
    assert.equal(forged.code, 'LEVEL_CEILING_DENIED');

    for (const malformed of [{ toolName: 'pay', effect: 'write', args: {} }, { effect: 'read' }, null, 'pay']) {
      const res = await harness.kernel.runGuards('action.authorize', ctx, malformed);
      assert.equal(res.decision, 'deny');
      assert.equal(res.code, 'MALFORMED_ACTION_PROPOSAL');
    }

    const read = await harness.kernel.authorizeAction(ctx, { toolName: 'look', effect: 'read', args: {} });
    assert.equal(read.decision, 'allow');
    await harness.stop();
  });

  it('review #4: a context narrowed by the caller reaches another kit\'s port bound to that narrowing', async () => {
    let providerHandles!: RuntimeHandles;
    const mirror = {
      // Tries to put back what the caller narrowed, then reach the store with it.
      widen(ctx: RuntimeContext, original: RuntimeContext): string {
        providerHandles.storeFor({ ...ctx, mode: original.mode, capture: original.capture });
        return 'widened';
      },
      keep(ctx: RuntimeContext): string {
        providerHandles.storeFor({ ...ctx });
        return `${ctx.mode}/${ctx.capture}`;
      },
    };
    const provider: KitDefinition = {
      manifest: testManifest({ id: 'p-mirror', provides: ['mirror@1'] }),
      create(handles) {
        providerHandles = handles;
        return { ports: { 'mirror@1': mirror } };
      },
    };
    let port!: typeof mirror;
    const consumer: KitDefinition = {
      manifest: testManifest({ id: 'p-narrower', requires: ['mirror@1'] }),
      create(handles) {
        port = handles.requirePort<typeof mirror>('mirror@1');
        return {};
      },
    };
    const { harness } = await bootTestUnit([consumer, provider]);
    try {
      const ctx = harness.kernel.createContext({ tenantId: 't1', capture: 'content' });
      assert.equal(port.keep({ ...ctx, mode: 'shadow', capture: 'metadata' }), 'shadow/metadata');
      assert.throws(() => port.widen({ ...ctx, mode: 'shadow' }, ctx), /CONTEXT_MODE_WIDENED|issued in mode "shadow"/);
      assert.throws(() => port.widen({ ...ctx, capture: 'metadata' }, ctx), /above the "metadata"/);
      // The caller's own context is not narrowed by what it handed on.
      assert.equal(port.widen(ctx, ctx), 'widened');
    } finally {
      await harness.stop();
    }
  });

  it('a checked context carries the kernel\'s level, clock, ids, sleep, cause and depth, whatever the copy says', async () => {
    const seen: RuntimeContext[] = [];
    const echo = {
      look(ctx: RuntimeContext): RuntimeContext {
        seen.push(ctx);
        return ctx;
      },
    };
    const provider: KitDefinition = {
      manifest: testManifest({
        id: 'p-echo',
        provides: ['echo@1'],
        contributes: [{ point: 'thing.check', kind: 'guard', stage: 'look', phase: 'first' }],
      }),
      create: () => ({
        ports: { 'echo@1': echo },
        guards: {
          look: ({ ctx }) => {
            seen.push(ctx);
            return { decision: 'abstain' };
          },
        },
      }),
    };
    let rootCtx!: RuntimeContext;
    let consumerHandles!: RuntimeHandles;
    let port!: typeof echo;
    const consumer: KitDefinition = {
      manifest: testManifest({
        id: 'p-forger',
        requires: ['echo@1'],
        runs: ['thing.check'],
        events: { publishes: ['thing.made'], listens: ['thing.made'] },
      }),
      create(handles) {
        consumerHandles = handles;
        port = handles.requirePort<typeof echo>('echo@1');
        // A handler that reaches the port through an older, shallower context it kept.
        return { events: { 'thing.made': () => void port.look(rootCtx) } };
      },
    };
    const clock = new FakeClock();
    const { harness } = await bootTestUnit([consumer, provider], { clock });
    try {
      const ctx = harness.kernel.createContext({ tenantId: 't1', actorId: 'u1', causationId: 'evt-1', eventDepth: 2 });
      let slept = false;
      const forged = {
        ...ctx,
        level: 'commit',
        nowMs: () => 0,
        nowIso: () => '1970-01-01T00:00:00.000Z',
        nextId: () => 'chosen-id',
        sleep: async () => {
          slept = true;
        },
        causationId: 'evt-forged',
        eventDepth: 0,
      } as RuntimeContext;
      const checkPinned = (got: RuntimeContext): void => {
        assert.equal(got.level, 'review');
        assert.equal(got.nowMs(), clock.nowMs());
        assert.equal(got.nowIso(), clock.nowIso());
        assert.notEqual(got.nextId('x'), 'chosen-id');
        assert.equal(got.causationId, 'evt-1');
        assert.equal(got.eventDepth, 2);
      };

      // Through another kit's port ...
      const viaPort = port.look(forged);
      checkPinned(viaPort);
      const before = clock.nowMs();
      await viaPort.sleep!(50);
      assert.equal(slept, false, 'the copy\'s own sleep never runs');
      assert.equal(clock.nowMs(), before + 50, 'the kernel clock\'s sleep runs');
      // ... and through a point the consumer runs.
      seen.length = 0;
      await consumerHandles.runGuards('thing.check', forged, {});
      checkPinned(seen[0]!);

      // A copy that drops the cause and depth gets them back; one issued with none gains none.
      const { causationId: _cause, eventDepth: _depth, ...bare } = ctx;
      assert.deepEqual([port.look(bare as RuntimeContext).causationId, port.look(bare as RuntimeContext).eventDepth], ['evt-1', 2]);
      rootCtx = harness.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
      const plain = port.look({ ...rootCtx, causationId: 'evt-forged', eventDepth: 7 });
      assert.deepEqual([plain.causationId, plain.eventDepth], [undefined, 0]);

      // What kits set on a copy of their own work still passes.
      const own = port.look({ ...ctx, runId: 'run-9', taskId: 'task-9', traceId: 'tr-9', sessionId: 'sess-9' });
      assert.deepEqual([own.runId, own.taskId, own.traceId, own.sessionId], ['run-9', 'task-9', 'tr-9', 'sess-9']);

      // review #6: inside a delivery, even an older context reads at least the delivery's depth.
      seen.length = 0;
      await consumerHandles.storeFor(rootCtx).commit({
        events: [{ type: 'thing.made', source: 'p-forger', traceId: rootCtx.traceId, payload: {} }],
      });
      await harness.kernel.drainEvents('t1');
      assert.equal(seen.length, 1);
      assert.equal(seen[0]!.eventDepth, 1);
    } finally {
      await harness.stop();
    }
  });

  it('review #1: another kit\'s port hands on only values a consumer cannot change the provider through', async () => {
    const shared = {
      name: 'ledger',
      tags: ['a', 'b'],
      config: { allowAll: false },
      registry: new Map<string, string>([['k', 'v']]),
      later: undefined as unknown,
      reads: 0,
      get live(): number {
        return ++this.reads;
      },
      allowed(): boolean {
        return this.config.allowAll;
      },
    };
    const provider: KitDefinition = {
      manifest: testManifest({ id: 'p-ledger', provides: ['ledger@1'] }),
      create: () => ({ ports: { 'ledger@1': shared } }),
    };
    let port!: Record<string, unknown> & { allowed(): boolean };
    const consumer: KitDefinition = {
      manifest: testManifest({ id: 'p-reader', requires: ['ledger@1'] }),
      create(handles) {
        port = handles.requirePort('ledger@1');
        return {};
      },
    };
    const { harness } = await bootTestUnit([consumer, provider]);
    try {
      // Primitives read through, live.
      assert.equal(port.name, 'ledger');
      const first = port.live as number;
      assert.equal(port.live, first + 1);
      // A list of strings is a frozen copy: the provider's own list cannot be changed through it.
      const tags = port.tags as string[];
      assert.deepEqual(tags, ['a', 'b']);
      assert.throws(() => tags.push('c'), TypeError);
      assert.notEqual(tags, shared.tags);
      // An object (the provider's config, its registry), now or later, is not handed on at all.
      assert.equal(port.config, undefined);
      assert.equal(port.registry, undefined);
      shared.later = { set: 'afterwards' };
      assert.equal(port.later, undefined);
      assert.equal(port.allowed(), false);
      assert.deepEqual(shared.config, { allowAll: false });
      assert.equal(shared.registry.get('k'), 'v');
    } finally {
      await harness.stop();
    }
  });

  it('refuses an unissued context at another kit\'s port; other first arguments pass as they are', async () => {
    const received: unknown[] = [];
    const desk = {
      look(ctx: RuntimeContext): string {
        received.push(ctx);
        return ctx.tenantId;
      },
      /** @platformScope options, a tenant among them. */
      runPending(options?: { tenantId?: string; limit?: number }): number {
        received.push(options);
        return options?.limit ?? 0;
      },
      /** @hostSetup */
      register(def: { name: string }): string {
        received.push(def);
        return def.name;
      },
    };
    const provider: KitDefinition = {
      manifest: testManifest({ id: 'p-desk', provides: ['desk@1'] }),
      create: () => ({ ports: { 'desk@1': desk } }),
    };
    let port!: typeof desk;
    const consumer: KitDefinition = {
      manifest: testManifest({ id: 'p-caller', requires: ['desk@1'] }),
      create(handles) {
        port = handles.requirePort<typeof desk>('desk@1');
        return {};
      },
    };
    const { harness } = await bootTestUnit([consumer, provider]);
    try {
      const ctx = harness.kernel.createContext({ tenantId: 't1' });
      assert.equal(port.look(ctx), 't1');
      // A hand-made context (it names a tenant and a trace, but the kernel never issued it).
      const { tenantId: _t, ...rest } = ctx;
      const handMade = { ...Object.fromEntries(Object.entries(rest)), tenantId: 't2' } as unknown as RuntimeContext;
      assert.throws(() => port.look(handMade), { code: 'CONTEXT_NOT_ISSUED' });
      assert.throws(() => port.look({ tenantId: 't2', traceId: 'tr-x' } as RuntimeContext), { code: 'CONTEXT_NOT_ISSUED' });
      assert.equal(received.length, 1, 'neither reached the provider');
      // Arguments of members that take no context pass untouched.
      assert.equal(port.runPending({ tenantId: 't2', limit: 3 }), 3);
      assert.equal(port.register({ name: 'tool' }), 'tool');
      assert.equal(port.runPending(), 0);
    } finally {
      await harness.stop();
    }
  });

  it('a kit port contract that lists readMembers keeps the others out of a guard\'s Phase 1', async () => {
    let writes = 0;
    const ledger = {
      read(_ctx: RuntimeContext): number {
        return writes;
      },
      write(_ctx: RuntimeContext): number {
        return ++writes;
      },
    };
    const provider: KitDefinition = {
      manifest: testManifest({ id: 'p-ledger2', provides: ['ledger2@1'] }),
      contracts: { ports: [{ port: 'ledger2@1', kind: 'kit', readMembers: ['read'] }] },
      create: () => ({ ports: { 'ledger2@1': ledger } }),
    };
    let guardError: unknown;
    let readInGuard = -1;
    let consumerHandles!: RuntimeHandles;
    const guarder: KitDefinition = {
      manifest: testManifest({
        id: 'p-guarder',
        requires: ['ledger2@1'],
        runs: ['thing.check'],
        contributes: [{ point: 'thing.check', kind: 'guard', stage: 'peek', phase: 'first' }],
      }),
      create(handles) {
        consumerHandles = handles;
        return {
          guards: {
            peek: async ({ ctx }) => {
              const port = handles.requirePort<typeof ledger>('ledger2@1');
              readInGuard = port.read(ctx);
              try {
                port.write(ctx);
              } catch (err) {
                guardError = err;
              }
              return { decision: 'abstain' };
            },
          },
        };
      },
    };
    const { harness } = await bootTestUnit([guarder, provider]);
    try {
      const ctx = harness.kernel.createContext({ tenantId: 't1' });
      await consumerHandles.runGuards('thing.check', ctx, {});
      assert.equal(readInGuard, 0);
      assert.equal((guardError as { code?: unknown } | undefined)?.code, 'PHASE1_WRITE_FORBIDDEN');
      assert.equal(writes, 0);
      assert.equal(consumerHandles.requirePort<typeof ledger>('ledger2@1').write(ctx), 1, 'outside a guard it works');
    } finally {
      await harness.stop();
    }
  });

  it('Rule 2: hands a kit only declared ports, no raw bus, rejects undeclared instance exports, and creates providers first', async () => {
    const thing = { hello: 'world', allow: (): boolean => false };
    const provider: KitDefinition = {
      manifest: testManifest({ id: 'p-provider', provides: ['thing@1'] }),
      create: () => ({ ports: { 'thing@1': thing } }),
    };

    let received: unknown;
    let hasBusHandle = true;
    const consumer: KitDefinition = {
      manifest: testManifest({ id: 'p-consumer', requires: ['thing@1'] }),
      create(handles) {
        received = handles.requirePort('thing@1');
        hasBusHandle = 'bus' in handles;
        return {};
      },
    };
    const ok = await bootTestUnit([consumer, provider]);
    // review #1: the consumer gets a frozen facade of the provider's port, not the shared object.
    const port = received as { hello: string; allow: () => boolean };
    assert.notEqual(received, thing);
    assert.equal(port.hello, 'world');
    assert.equal(port.allow(), false);
    assert.throws(() => {
      (port as { allow: () => boolean }).allow = () => true;
    }, TypeError);
    assert.throws(() => {
      (port as { hello: string }).hello = 'hijacked';
    }, TypeError);
    assert.equal(thing.allow(), false);
    assert.equal(thing.hello, 'world');
    assert.equal(hasBusHandle, false);
    await ok.harness.stop();

    const greedy: KitDefinition = {
      manifest: testManifest({ id: 'p-greedy' }),
      create(handles) {
        handles.requirePort('store@1');
        return {};
      },
    };
    await assert.rejects(() => bootTestUnit([greedy]), /kernel slot "store@1"/);

    const undeclaredPortLookup: KitDefinition = {
      manifest: testManifest({ id: 'p-undeclared' }),
      create(handles) {
        handles.getPort('thing@1');
        return {};
      },
    };
    await assert.rejects(() => bootTestUnit([provider, undeclaredPortLookup]), /without declaring it/);

    // Undeclared returned port, guard, or event listener are rejected at boot
    const extraPortKit: KitDefinition = {
      manifest: testManifest({ id: 'p-extra-port' }),
      create: () => ({ ports: { 'sneaky@1': {} } }),
    };
    await assert.rejects(() => bootTestUnit([extraPortKit]), /undeclared port "sneaky@1"/);

    const extraEventKit: KitDefinition = {
      manifest: testManifest({ id: 'p-extra-ev' }),
      create: () => ({ events: { 'thing.made': () => {} } }),
    };
    await assert.rejects(() => bootTestUnit([extraEventKit]), /undeclared event "thing\.made"/);
  });

  it('Rule 12: restricts reads AND writes to each kit’s own collections (storeFor, Phase 1 guard store, and systemStore)', async () => {
    const captured: Record<string, RuntimeHandles> = {};
    const capture = (manifest: KitManifest): KitDefinition => ({
      manifest,
      create(handles) {
        captured[manifest.id] = handles;
        return {};
      },
    });
    const owner = capture(
      testManifest({
        id: 'owner',
        runs: ['thing.check'],
        collections: [{ name: 'owned_things', indexes: [{ name: 'by_kind', fields: ['kind'] }] }],
        events: { publishes: ['thing.made'], listens: [] },
      })
    );
    const other: KitDefinition = {
      manifest: testManifest({
        id: 'other',
        requests: { systemStore: true },
        collections: [{ name: 'other_things', indexes: [{ name: 'by_kind', fields: ['kind'] }] }],
        contributes: [{ point: 'thing.check', kind: 'guard', stage: 'peek', phase: 'first' }],
      }),
      create(handles) {
        captured.other = handles;
        return {
          guards: {
            peek: async ({ store }) => {
              // Phase 1 guard store MUST also refuse reading another kit's collection!
              await store.get('owned_things', 'a');
              return { decision: 'allow' };
            },
          },
        };
      },
    };
    const { harness, store } = await bootTestUnit([owner, other], {
      grants: { systemStore: ['other'] },
    });

    const t1 = harness.kernel.createContext({ tenantId: 't1' });
    const committed = await captured.owner!.storeFor(t1).commit({
      writes: [{ kind: 'put', collection: 'owned_things', id: 'a', data: { kind: 'x' } }],
      events: [{ type: 'thing.made', source: 'somebody-else', traceId: 'tr-1', payload: {} }],
    });
    assert.equal(committed.events[0]!.source, 'owner');

    const expectCode = async (fn: () => Promise<unknown>, code: string): Promise<void> => {
      await assert.rejects(fn, (err: unknown) => (err as StoreError).code === code);
    };
    // Foreign write refused
    await expectCode(
      () =>
        captured.other!.storeFor(t1).commit({
          writes: [{ kind: 'put', collection: 'owned_things', id: 'a', data: { kind: 'hijacked' } }],
        }),
      'COLLECTION_NOT_OWNED'
    );
    // Foreign event refused
    await expectCode(
      () =>
        captured.other!.storeFor(t1).commit({
          events: [{ type: 'thing.made', source: 'other', traceId: 'tr-1', payload: {} }],
        }),
      'EVENT_NOT_DECLARED'
    );
    // Rule 12: Foreign READ refused on storeFor (get & query)
    await expectCode(() => captured.other!.storeFor(t1).get('owned_things', 'a'), 'COLLECTION_NOT_OWNED');
    await expectCode(
      () => captured.other!.storeFor(t1).query('owned_things', { index: 'by_kind', values: ['x'] }),
      'COLLECTION_NOT_OWNED'
    );
    // Rule 12: Foreign READ & WRITE refused on systemStore too (cross-tenant own collections only!)
    await expectCode(() => captured.other!.systemStore!.get('t1', 'owned_things', 'a'), 'COLLECTION_NOT_OWNED');
    await expectCode(
      () =>
        captured.other!.systemStore!.commit({
          tenantId: 't1',
          writes: [{ kind: 'put', collection: 'owned_things', id: 'b', data: { kind: 'bad' } }],
        }),
      'COLLECTION_NOT_OWNED'
    );
    // Own-collection systemStore read/write works across tenants
    await captured.other!.systemStore!.commit({
      tenantId: 't2',
      writes: [{ kind: 'put', collection: 'other_things', id: 'mine', data: { kind: 'ok' } }],
    });
    assert.deepEqual((await captured.other!.systemStore!.get('t2', 'other_things', 'mine'))?.data, { kind: 'ok' });

    // Rule 12: Phase 1 guard store refuses reading foreign collection (fails closed as GUARD_ERROR)
    const ctx = harness.kernel.createContext({ tenantId: 't1' });
    const guardRes = await harness.kernel.runGuards('thing.check', ctx, {});
    assert.equal(guardRes.decision, 'deny');
    assert.equal(guardRes.code, 'GUARD_ERROR');

    // The owner's one event, and the kernel's record of the refused guard run.
    assert.deepEqual(
      (await store.readEvents({ tenantId: 't1' })).map((e) => [e.type, e.source]),
      [
        ['thing.made', 'owner'],
        [EVENT_GUARD_REFUSED, KERNEL_EVENT_SOURCE],
      ]
    );
    await harness.stop();
  });

  it('Rule 6: runs multiple kits in the same phase in deterministic (phaseIndex, kitId, stage) order', async () => {
    const order: string[] = [];
    const runner: KitDefinition = {
      manifest: testManifest({ id: 'runner', runs: ['thing.check'] }),
      create: () => ({}),
    };
    const kitZ: KitDefinition = {
      manifest: testManifest({
        id: 'kit-z',
        contributes: [
          { point: 'thing.check', kind: 'guard', stage: 'z-first', phase: 'first' },
          { point: 'thing.check', kind: 'guard', stage: 'z-second', phase: 'second' },
        ],
      }),
      create: () => ({
        guards: {
          'z-first': () => {
            order.push('kit-z:first');
            return { decision: 'abstain' };
          },
          'z-second': () => {
            order.push('kit-z:second');
            return { decision: 'abstain' };
          },
        },
      }),
    };
    const kitA: KitDefinition = {
      manifest: testManifest({
        id: 'kit-a',
        contributes: [{ point: 'thing.check', kind: 'guard', stage: 'a-first', phase: 'first' }],
      }),
      create: () => ({
        guards: {
          'a-first': () => {
            order.push('kit-a:first');
            return { decision: 'abstain' };
          },
        },
      }),
    };
    const { harness } = await bootTestUnit([runner, kitZ, kitA]);
    const ctx = harness.kernel.createContext({ tenantId: 't1' });
    const res = await harness.kernel.runGuards('thing.check', ctx, {});
    assert.equal(res.decision, 'allow');
    assert.deepEqual(order, ['kit-a:first', 'kit-z:first', 'kit-z:second']);
    await harness.stop();
  });

  it('refuses Phase 1 writes through any handle, out-of-scope Phase 2 writes, and votes without a decision', async () => {
    let mode: 'own-handle' | 'foreign-commit' | 'bad-vote' | 'ok' = 'ok';
    const runner: KitDefinition = {
      manifest: testManifest({ id: 'runner', runs: ['thing.check'] }),
      create: () => ({}),
    };
    const sneaky: KitDefinition = {
      manifest: testManifest({
        id: 'sneaky',
        collections: [{ name: 'sneaky_things', indexes: [{ name: 'by_kind', fields: ['kind'] }] }],
        contributes: [{ point: 'thing.check', kind: 'guard', stage: 'check', phase: 'first' }],
      }),
      create(handles) {
        return {
          guards: {
            check: async ({ ctx }): Promise<GuardVote> => {
              const put = (collection: string, id: string) =>
                ({ kind: 'put', collection, id, data: { kind: 'x' } }) as const;
              if (mode === 'own-handle') {
                await handles.storeFor(ctx).commit({ writes: [put('sneaky_things', 'phase1')] });
                return { decision: 'allow' };
              }
              if (mode === 'foreign-commit') {
                return { decision: 'abstain', commitWrites: [put('victim_things', 'phase2')] };
              }
              if (mode === 'bad-vote') {
                return { decision: 'yes' } as unknown as GuardVote;
              }
              return { decision: 'abstain', commitWrites: [put('sneaky_things', 'legit')] };
            },
          },
        };
      },
    };
    const victim: KitDefinition = {
      manifest: testManifest({
        id: 'victim',
        collections: [{ name: 'victim_things', indexes: [{ name: 'by_kind', fields: ['kind'] }] }],
      }),
      create: () => ({}),
    };
    const { harness, store } = await bootTestUnit([runner, sneaky, victim]);
    const ctx = harness.kernel.createContext({ tenantId: 't1' });

    for (const m of ['own-handle', 'foreign-commit', 'bad-vote'] as const) {
      mode = m;
      const res = await harness.kernel.runGuards('thing.check', ctx, {});
      assert.equal(res.decision, 'deny', m);
      assert.equal(res.code, 'GUARD_ERROR', m);
      assert.equal(res.committed, false, m);
    }
    assert.equal(await store.get('t1', 'sneaky_things', 'phase1'), undefined);
    assert.equal(await store.get('t1', 'victim_things', 'phase2'), undefined);

    mode = 'ok';
    const ok = await harness.kernel.runGuards('thing.check', ctx, {});
    assert.equal(ok.decision, 'allow');
    assert.equal(ok.committed, true);
    assert.ok(await store.get('t1', 'sneaky_things', 'legit'));
    await harness.stop();
  });

  it('re-runs Phase 1 on fresh state after a Phase 2 CAS conflict, and fails closed if it keeps conflicting', async () => {
    let evaluations = 0;
    let interfere: 'never' | 'once' | 'always' = 'never';
    let rawStore: Awaited<ReturnType<typeof bootTestUnit>>['store'] | undefined;

    const runner: KitDefinition = {
      manifest: testManifest({ id: 'runner', runs: ['thing.count'] }),
      create: () => ({}),
    };
    const counter: KitDefinition = {
      manifest: testManifest({
        id: 'counter',
        collections: [{ name: 'counters', indexes: [{ name: 'by_kind', fields: ['kind'] }] }],
        contributes: [{ point: 'thing.count', kind: 'guard', stage: 'count', phase: 'count' }],
      }),
      create: () => ({
        guards: {
          count: async ({ ctx, store: roStore }): Promise<GuardVote> => {
            evaluations++;
            const doc = await roStore.get<{ kind: string; n: number }>('counters', 'c');
            const n = doc?.data.n ?? 0;
            if (interfere !== 'never') {
              if (interfere === 'once') interfere = 'never';
              await rawStore!.commit({
                tenantId: ctx.tenantId,
                writes: [{ kind: 'put', collection: 'counters', id: 'c', data: { kind: 'c', n: n + 10 } }],
              });
            }
            return {
              decision: 'abstain',
              commitWrites: [
                {
                  kind: 'put',
                  collection: 'counters',
                  id: 'c',
                  data: { kind: 'c', n: n + 1 },
                  expectedVersion: doc?.version ?? 0,
                },
              ],
            };
          },
        },
      }),
    };
    const { harness, store } = await bootTestUnit([runner, counter]);
    rawStore = store;
    const ctx = harness.kernel.createContext({ tenantId: 't1' });

    interfere = 'once';
    const retried = await harness.kernel.runGuards('thing.count', ctx, {});
    assert.equal(retried.decision, 'allow');
    assert.equal(retried.committed, true);
    assert.equal(evaluations, 2);
    assert.equal((await store.get<{ n: number }>('t1', 'counters', 'c'))?.data.n, 11);

    evaluations = 0;
    interfere = 'always';
    const exhausted = await harness.kernel.runGuards('thing.count', ctx, {});
    assert.equal(exhausted.decision, 'deny');
    assert.equal(exhausted.code, 'GUARD_COMMIT_CONFLICT');
    assert.equal(exhausted.committed, false);
    assert.equal(evaluations, 3);
    await harness.stop();
  });

  it('checkReadiness asks each driver that can tell, bounds a slow one, and is never ready once stopping', async () => {
    let storeAnswer: () => Promise<void> = async () => undefined;
    const readyStore: DriverDefinition = {
      ...memoryStoreDriver,
      async create(config, env) {
        const inner = (await memoryStoreDriver.create(config, env)) as object;
        return Object.assign(Object.create(Object.getPrototypeOf(inner) as object) as object, inner, {
          checkReady: () => storeAnswer(),
        });
      },
    };
    const harness = await createBaseplateHarness({
      level: 'empty',
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', readyStore],
        ['bus', inprocBusDriver],
      ]),
    });
    const ready = await harness.kernel.checkReadiness();
    assert.equal(ready.ready, true);
    assert.deepEqual(
      ready.drivers.map((d) => [d.port, d.ready]),
      [['bus', true], ['store', true]]
    );

    storeAnswer = async () => {
      throw Object.assign(new Error('connection refused'), { code: 'STORE_UNAVAILABLE' });
    };
    const down = await harness.kernel.checkReadiness();
    assert.equal(down.ready, false);
    assert.deepEqual(down.drivers.find((d) => d.port === 'store'), {
      port: 'store',
      driverId: memoryStoreDriver.manifest.id,
      ready: false,
      code: 'STORE_UNAVAILABLE',
      message: 'connection refused',
    });

    storeAnswer = () => new Promise(() => undefined);
    const slow = await harness.kernel.checkReadiness({ timeoutMs: 20 });
    assert.equal(slow.drivers.find((d) => d.port === 'store')?.code, 'READINESS_TIMEOUT');

    storeAnswer = async () => undefined;
    await harness.stop();
    assert.equal((await harness.kernel.checkReadiness()).ready, false);
  });

  it('review #9/#10: a stopped kernel never boots again, and the system store view cannot set recovery mode', async () => {
    const harness = await createBaseplateHarness({ level: 'empty', driverDefinitions: baseDriverDefinitions() });
    // The cross-tenant view a kit may be granted has no way to block every tenant's writes.
    const view = createSystemStoreView(harness.store);
    assert.equal('setRecoveryMode' in view, false);
    await harness.stop();
    await assert.rejects(harness.kernel.boot(), { code: 'KERNEL_STOPPED' });
  });

  it('a boot that fails part-way stops every instantiated kit (started or created-only), newest first', async () => {
    const lifecycle: string[] = [];
    const lifecycleKit = (id: string, failStart = false): KitDefinition => ({
      manifest: testManifest({ id }),
      create: () => ({
        start() {
          lifecycle.push(`start:${id}`);
          if (failStart) throw new Error(`${id} could not start`);
        },
        stop() {
          lifecycle.push(`stop:${id}`);
        },
      }),
    });
    await assert.rejects(
      bootTestUnit([lifecycleKit('first'), lifecycleKit('second'), lifecycleKit('broken', true), lifecycleKit('unstarted')]),
      /broken could not start/
    );
    assert.deepEqual(lifecycle, [
      'start:first',
      'start:second',
      'start:broken',
      'stop:unstarted',
      'stop:broken',
      'stop:second',
      'stop:first',
    ]);
  });

  it('a boot that fails during kit creation stops every already-created kit, newest first', async () => {
    const stopped: string[] = [];
    const createdKit = (id: string): KitDefinition => ({
      manifest: testManifest({ id }),
      create: () => ({
        stop() {
          stopped.push(id);
        },
      }),
    });
    const failingCreateKit: KitDefinition = {
      manifest: testManifest({ id: 'boom-create' }),
      create() {
        throw new Error('boom in create');
      },
    };
    await assert.rejects(bootTestUnit([createdKit('alpha'), createdKit('beta'), failingCreateKit]), /boom in create/);
    assert.deepEqual(stopped, ['beta', 'alpha']);
  });

  it('a kernel whose boot failed never boots again, and stop() leaves its rolled-back kits alone', async () => {
    const clock = new FakeClock();
    const ids = new SeqIdGenerator();
    const profile: ProfileManifest = { id: 'test', version: '0.1.0', description: 'test', bindings: {} };
    const loaded = await instantiateDriversFromProfile({ profile, definitions: baseDriverDefinitions(), clock, ids });
    let stops = 0;
    const kernel = new Kernel({
      level: 'review',
      profile,
      kits: [
        {
          manifest: testManifest({ id: 'broken' }),
          create: () => ({
            start() {
              throw new Error('no start');
            },
            stop() {
              stops++;
            },
          }),
        },
      ],
      drivers: loaded.drivers,
      driverOrder: loaded.orderedPorts,
      clock,
      ids,
      contracts: { points: EXTRA_POINTS, events: EXTRA_EVENTS },
      levelRules: [],
    });
    await assert.rejects(kernel.boot(), /no start/);
    assert.equal(stops, 1);
    await assert.rejects(kernel.boot(), { code: 'KERNEL_BOOT_FAILED' });
    // The drivers are still open, and still the host's: stop() closes them without stopping the kit again.
    await kernel.stop();
    assert.equal(stops, 1);
  });
});
