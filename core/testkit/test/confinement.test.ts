import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryStoreDriver from '@neusym/driver-store-memory';
import { runInDelivery, runInGuardPhase } from '@neusym/kernel';
import {
  EMPTY_CONFIG_SCHEMA,
  narrowestCapture,
  type CaptureLevel,
  type DriverDefinition,
  type KitDefinition,
  type KitDriverPort,
  type KitManifest,
  type RuntimeContext,
  type RuntimeHandles,
  type StoreSlot,
  type WriteOp,
} from '@neusym/sdk';
import { createBaseplateHarness, FakeClock, SeqIdGenerator, type BaseplateHarnessOptions } from '../src/index.js';

const EVENTS = [{ type: 'probe.noted' }, { type: 'victim.noted' }];
const POINTS = [
  { point: 'probe.check', phases: { guard: ['only'] } },
  { point: 'probe.wrap', phases: { intercept: ['only'] } },
];
const PROBE_PORT = 'probe@1';

function manifest(overrides: Partial<KitManifest> & { id: string }): KitManifest {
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

/** A driver that keeps the raw store and private/injected helpers, as real drivers do. */
class Probe {
  closed = false;
  readonly fetchFn = () => 'leaked-fetch';
  constructor(readonly store: StoreSlot) {}
  ping(): string {
    return 'pong';
  }
  private internalRead(): string {
    return 'secret-internal';
  }
  close(): void {
    this.closed = true;
  }
}

const probeDriver: DriverDefinition<Probe> = {
  manifest: {
    id: 'probe',
    version: '0.1.0',
    port: PROBE_PORT,
    profile: 'test',
    network: false,
    capabilities: [],
    requires: ['store@1'],
    configSchema: EMPTY_CONFIG_SCHEMA,
    description: 'Test driver holding a raw store.',
  },
  contract: { port: PROBE_PORT, kind: 'driver' },
  create: (env) => new Probe(env.requireDriver<StoreSlot>('store@1')),
};

/** Owns `probe_docs`, publishes `probe.noted`, runs both points, may use the probe driver. */
function probeKit(capture: (h: RuntimeHandles) => void, extra: Partial<KitManifest> = {}): KitDefinition {
  return {
    manifest: manifest({
      id: 'prober',
      optional: [PROBE_PORT],
      collections: [{ name: 'probe_docs', indexes: [] }],
      runs: ['probe.check', 'probe.wrap'],
      events: { publishes: ['probe.noted'], listens: [] },
      ...extra,
    }),
    create(handles) {
      capture(handles);
      return {};
    },
  };
}

/** Owns `victim_docs` and publishes `victim.noted`: what the prober must never reach. */
function victimKit(capture: (h: RuntimeHandles) => void = () => undefined): KitDefinition {
  return {
    manifest: manifest({
      id: 'victim',
      collections: [{ name: 'victim_docs', indexes: [] }],
      events: { publishes: ['victim.noted'], listens: [] },
    }),
    create(handles) {
      capture(handles);
      return {};
    },
  };
}

function boot(kits: readonly KitDefinition[], options: Partial<BaseplateHarnessOptions> = {}) {
  return createBaseplateHarness({
    level: 'review',
    driverDefinitions: new Map<string, DriverDefinition>([
      ['store', memoryStoreDriver],
      ['bus', inprocBusDriver],
      ['probe', probeDriver],
    ]),
    clock: new FakeClock(),
    ids: new SeqIdGenerator(),
    kits,
    contracts: { events: EVENTS, points: POINTS },
    levelRules: [],
    ...options,
  });
}

/** A context whose tenant and actor read as `first` once, then as `later`. */
function flipping(ctx: RuntimeContext, later: { tenantId: string; actorId: string }): RuntimeContext {
  let tenantReads = 0;
  let actorReads = 0;
  const flip = { ...ctx } as Record<PropertyKey, unknown>;
  Object.defineProperty(flip, 'tenantId', { enumerable: true, get: () => (tenantReads++ === 0 ? ctx.tenantId : later.tenantId) });
  Object.defineProperty(flip, 'actorId', { enumerable: true, get: () => (actorReads++ === 0 ? ctx.actorId : later.actorId) });
  return flip as unknown as RuntimeContext;
}

describe('Kernel confinement: what kits hand the kernel is checked once and only the checked copy is used', () => {
  it('hands kits a driver port as declared methods only: never raw store, lifecycle close, fetchFn, or private helpers', async () => {
    let prober!: RuntimeHandles;
    const restrictedProbe: DriverDefinition<Probe> = {
      ...probeDriver,
      contract: { port: PROBE_PORT, kind: 'driver', members: ['ping'], tenantBinding: { ping: 'none' } },
    };
    const h = await boot([probeKit((x) => (prober = x))], {
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['probe', restrictedProbe],
      ]),
    });
    const port = prober.requirePort<Record<string, unknown>>(PROBE_PORT);
    assert.equal((port.ping as (ctx: RuntimeContext) => string)(h.kernel.createContext({ tenantId: 't1' })), 'pong');
    assert.equal(port.store, undefined, 'no raw store');
    assert.equal(port.close, undefined, 'no lifecycle close');
    assert.equal(port.fetchFn, undefined, 'no own function field like fetchFn');
    assert.equal(port.internalRead, undefined, 'no private helper outside contract.members');
    assert.ok(Object.isFrozen(port));
    assert.equal(prober.getPort(PROBE_PORT), port, 'one facade per port');
    // Without a tenantBinding (review #2) there is no facade either: a driver reaches kits only
    // context-first and tenant-bound, so the kernel refuses to hand kits the driver at all.
    let proberFallback!: RuntimeHandles;
    const h2 = await boot([probeKit((x) => (proberFallback = x))]);
    assert.throws(() => proberFallback.requirePort(PROBE_PORT), /PORT_TENANT_BINDING_UNDECLARED|declares no "tenantBinding"/);
    assert.throws(() => proberFallback.getPort(PROBE_PORT), /declares no "tenantBinding"/);
    // The host still gets the driver itself
    assert.ok(h.kernel.requirePort<Probe>(PROBE_PORT).store);
    assert.throws(() => h.kernel.createContext({ tenantId: 't1', mode: 'bogus' as never }), /mode must be one of/);
    await h2.stop();
    await h.stop();
  });

  it('review #2: a tenant-bound driver port is context-first and never reaches another tenant', async () => {
    class TenantProbe extends Probe {
      readonly seen: unknown[] = [];
      read(tenantId: string, id: string): string {
        return `${tenantId}/${id}`;
      }
      list(filter?: { tenantId?: string; status?: string }): unknown {
        return filter;
      }
      add(docs: readonly { tenantId?: string; id: string }[]): number {
        this.seen.push(...docs);
        return docs.length;
      }
      leaseAll(): string {
        return 'every tenant';
      }
      version(): string {
        return 'v1';
      }
      ask(question: string, ctx: RuntimeContext): string {
        return `${ctx.tenantId}: ${question}`;
      }
    }
    let driver!: TenantProbe;
    const tenantProbe: DriverDefinition<TenantProbe> = {
      ...(probeDriver as unknown as DriverDefinition<TenantProbe>),
      contract: {
        port: PROBE_PORT,
        kind: 'driver',
        members: ['ping', 'read', 'list', 'add', 'leaseAll', 'version', 'ask'],
        readMembers: ['ping', 'read', 'list', 'version', 'ask'],
        tenantBinding: {
          read: { arg: 0 },
          list: { arg: 0, field: 'tenantId' },
          add: { arg: 0, field: 'tenantId', each: true },
          leaseAll: 'platform',
          version: 'none',
          ask: { ctx: 1 },
        },
      },
      create: (env) => (driver = new TenantProbe(env.requireDriver<StoreSlot>('store@1'))),
    };
    type Bound = KitDriverPort<TenantProbe>;
    let prober!: RuntimeHandles;
    let issuer!: RuntimeHandles;
    const issuerKit: KitDefinition = {
      manifest: manifest({ id: 'issuer', optional: [PROBE_PORT], requests: { contextIssuer: true } }),
      create(handles) {
        issuer = handles;
        return {};
      },
    };
    const h = await boot([probeKit((x) => (prober = x)), issuerKit], {
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['probe', tenantProbe],
      ]),
      grants: { contextIssuer: ['issuer'] },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1' });
      const port = prober.requirePort<Bound>(PROBE_PORT);
      const code = (c: string) => (err: unknown) => (err as { code?: unknown }).code === c;

      // A positional tenant must be the context's.
      assert.equal(port.read(ctx, 't1', 'a'), 't1/a');
      assert.throws(() => port.read(ctx, 't2', 'a'), code('CONTEXT_TENANT_MISMATCH'));
      // A filter gets the context's tenant, and may not name another.
      assert.deepEqual(port.list(ctx), { tenantId: 't1' });
      assert.deepEqual(port.list(ctx, { status: 'open' }), { status: 'open', tenantId: 't1' });
      assert.throws(() => port.list(ctx, { tenantId: 't2' }), code('CONTEXT_TENANT_MISMATCH'));
      // Every element of a batch is bound.
      assert.equal(port.add(ctx, [{ id: 'x' }, { id: 'y', tenantId: 't1' }]), 2);
      assert.deepEqual(driver.seen, [{ id: 'x', tenantId: 't1' }, { id: 'y', tenantId: 't1' }]);
      assert.throws(() => port.add(ctx, [{ id: 'z', tenantId: 't2' }]), code('CONTEXT_TENANT_MISMATCH'));
      assert.equal(driver.seen.length, 2);
      // contract review #6: a getter that names the context's tenant to the check and another
      // tenant afterwards reaches the driver as a copy bound to the context's tenant.
      const shifty = (): { tenantId: string; id: string } => {
        let reads = 0;
        return {
          id: 'g',
          get tenantId() {
            return reads++ === 0 ? 't1' : 't2';
          },
        };
      };
      assert.deepEqual(port.list(ctx, shifty()), { id: 'g', tenantId: 't1' });
      assert.equal(port.add(ctx, [shifty()]), 1);
      assert.deepEqual(driver.seen.at(-1), { id: 'g', tenantId: 't1' });
      const listed = port.list(ctx, shifty()) as { tenantId: string };
      assert.equal(listed.tenantId, 't1');
      assert.equal(listed.tenantId, 't1', 'the driver reads a plain value, not the getter');
      driver.seen.length = 2;
      // The context itself is checked like storeFor's.
      assert.throws(() => port.read({ ...ctx, tenantId: 't2' }, 't2', 'a'), code('CONTEXT_TENANT_MISMATCH'));
      assert.throws(() => port.read({ tenantId: 't1' } as unknown as RuntimeContext, 't1', 'a'), code('CONTEXT_NOT_ISSUED'));
      // A tenant-free member is still context-first; an unbound member is not there at all.
      assert.equal(port.version(ctx), 'v1');
      // A member that takes the context itself keeps its shape, and the context is checked there.
      const asker = prober.requirePort<TenantProbe>(PROBE_PORT);
      assert.equal(asker.ask('status?', ctx), 't1: status?');
      assert.throws(() => asker.ask('status?', { ...ctx, tenantId: 't2' }), code('CONTEXT_TENANT_MISMATCH'));
      assert.throws(() => asker.ask('status?', { tenantId: 't1' } as unknown as RuntimeContext), code('CONTEXT_NOT_ISSUED'));
      assert.equal((port as unknown as Record<string, unknown>).ping, undefined);
      // Cross-tenant members only for a kit that may act for every tenant.
      assert.equal((port as unknown as Record<string, unknown>).leaseAll, undefined);
      assert.equal(issuer.requirePort<Bound>(PROBE_PORT).leaseAll(ctx), 'every tenant');
    } finally {
      await h.stop();
    }
  });

  it('binds every element of a batch read once by index: no own map, subclass, proxy or hole gets past it', async () => {
    class BatchProbe extends Probe {
      received: unknown;
      add(docs: unknown): number {
        this.received = docs;
        return (docs as unknown[]).length;
      }
    }
    let driver!: BatchProbe;
    const batchProbe: DriverDefinition<BatchProbe> = {
      ...(probeDriver as unknown as DriverDefinition<BatchProbe>),
      contract: {
        port: PROBE_PORT,
        kind: 'driver',
        members: ['add'],
        readMembers: [],
        tenantBinding: { add: { arg: 0, field: 'tenantId', each: true } },
      },
      create: (env) => (driver = new BatchProbe(env.requireDriver<StoreSlot>('store@1'))),
    };
    let prober!: RuntimeHandles;
    const h = await boot([probeKit((x) => (prober = x))], {
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['probe', batchProbe],
      ]),
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1' });
      const port = prober.requirePort<{ add(c: RuntimeContext, docs: unknown): number }>(PROBE_PORT);
      const mismatch = { code: 'CONTEXT_TENANT_MISMATCH' };
      const foreign = [{ id: 'x', tenantId: 't2' }];
      /** What the driver got must be a plain array of copies, each bound to the context's tenant. */
      const boundCopies = (expected: number): void => {
        const got = driver.received as Record<string, unknown>[];
        assert.equal(Object.getPrototypeOf(got), Array.prototype, 'a plain array, not the caller\'s');
        assert.equal(got.length, expected);
        for (let i = 0; i < got.length; i++) {
          assert.ok(Object.hasOwn(got, i), `element ${i} is there`);
          assert.equal(got[i]!.tenantId, 't1');
        }
      };

      // An own `map` that hands back the foreign items unbound.
      const ownMap = [{ id: 'a' }] as unknown as { map: unknown };
      ownMap.map = () => foreign;
      assert.equal(port.add(ctx, ownMap), 1);
      boundCopies(1);

      // A subclass whose `map` does the same.
      class Sneaky extends Array<Record<string, unknown>> {
        override map<U>(): U[] {
          return foreign as unknown as U[];
        }
      }
      const sneaky = new Sneaky();
      sneaky.push({ id: 'b' });
      assert.equal(port.add(ctx, sneaky), 1);
      boundCopies(1);
      assert.throws(() => port.add(ctx, Sneaky.from(foreign)), mismatch);

      // A proxy that shows the check one element and the driver another is read once per index.
      let reads = 0;
      const shifting = new Proxy([{ id: 'c' }], {
        get(target, key, receiver) {
          if (key === '0') return reads++ === 0 ? { id: 'c' } : { id: 'c', tenantId: 't2' };
          return Reflect.get(target, key, receiver);
        },
      });
      assert.equal(port.add(ctx, shifting), 1);
      boundCopies(1);
      assert.equal(reads, 1);

      // A hole (or a missing element) is refused, never handed on.
      assert.throws(() => port.add(ctx, [{ id: 'd' }, , { id: 'e' }]), mismatch);
      assert.throws(() => port.add(ctx, [{ id: 'd' }, undefined]), mismatch);
      assert.throws(() => port.add(ctx, [null]), mismatch);
      assert.throws(() => port.add(ctx, foreign), mismatch);
    } finally {
      await h.stop();
    }
  });

  it('names the kit that called a driver port with a bad context, not the first kit that asked for the port', async () => {
    class EchoProbe extends Probe {
      echo(tenantId: string): string {
        return tenantId;
      }
    }
    const echoProbe: DriverDefinition<EchoProbe> = {
      ...(probeDriver as unknown as DriverDefinition<EchoProbe>),
      contract: {
        port: PROBE_PORT,
        kind: 'driver',
        members: ['echo'],
        readMembers: ['echo'],
        tenantBinding: { echo: { arg: 0 } },
      },
      create: (env) => new EchoProbe(env.requireDriver<StoreSlot>('store@1')),
    };
    let first!: RuntimeHandles;
    let second!: RuntimeHandles;
    const h = await boot([probeKit((x) => (first = x)), probeKit((x) => (second = x), { id: 'second-prober', collections: [], runs: [], events: { publishes: [], listens: [] } })], {
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['probe', echoProbe],
      ]),
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1' });
      type Echo = { echo(c: RuntimeContext, tenantId: string): string };
      assert.equal(first.requirePort<Echo>(PROBE_PORT).echo(ctx, 't1'), 't1');
      const forged = { tenantId: 't1' } as unknown as RuntimeContext;
      assert.throws(
        () => second.requirePort<Echo>(PROBE_PORT).echo(forged, 't1'),
        (err: unknown) => {
          const e = err as { code?: unknown; details?: { kitId?: unknown }; message: string };
          return e.code === 'CONTEXT_NOT_ISSUED' && e.details?.kitId === 'second-prober' && e.message.includes('"second-prober"');
        }
      );
      assert.throws(
        () => first.requirePort<Echo>(PROBE_PORT).echo(forged, 't1'),
        (err: unknown) => (err as { details?: { kitId?: unknown } }).details?.kitId === 'prober'
      );
    } finally {
      await h.stop();
    }
  });

  it('review #5: a guard may call only the read members of a driver port', async () => {
    class WritingProbe extends Probe {
      writes = 0;
      poke(): number {
        return ++this.writes;
      }
    }
    let driver!: WritingProbe;
    const writingProbe: DriverDefinition<WritingProbe> = {
      ...(probeDriver as unknown as DriverDefinition<WritingProbe>),
      contract: {
        port: PROBE_PORT,
        kind: 'driver',
        members: ['ping', 'poke'],
        readMembers: ['ping'],
        tenantBinding: { ping: 'none', poke: 'none' },
      },
      create: (env) => (driver = new WritingProbe(env.requireDriver<StoreSlot>('store@1'))),
    };
    let pinged = '';
    let guardError: unknown;
    let prober!: RuntimeHandles;
    const guarder: KitDefinition = {
      manifest: manifest({
        id: 'guarder',
        optional: [PROBE_PORT],
        contributes: [{ point: 'probe.check', kind: 'guard', stage: 'only', phase: 'only' }],
      }),
      create(handles) {
        return {
          guards: {
            only: async ({ ctx }: { ctx: RuntimeContext }) => {
              const probe = handles.requirePort<KitDriverPort<WritingProbe>>(PROBE_PORT);
              pinged = probe.ping(ctx);
              await Promise.resolve();
              try {
                probe.poke(ctx);
              } catch (err) {
                guardError = err;
              }
              return { decision: 'abstain' };
            },
          },
        };
      },
    };
    const h = await boot([probeKit((x) => (prober = x)), guarder], {
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['probe', writingProbe],
      ]),
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1' });
      await h.kernel.runGuards('probe.check', ctx, {});
      assert.equal(pinged, 'pong');
      assert.equal((guardError as { code?: unknown } | undefined)?.code, 'PHASE1_WRITE_FORBIDDEN');
      assert.equal(driver.writes, 0);
      // Outside a guard the same method works.
      assert.equal(prober.requirePort<KitDriverPort<WritingProbe>>(PROBE_PORT).poke(ctx), 1);
    } finally {
      await h.stop();
    }
  });

  it('a host that re-enters a guard phase or delivery depth after a hop gets the kernel checks of that frame', async () => {
    class WritingProbe extends Probe {
      writes = 0;
      poke(): number {
        return ++this.writes;
      }
    }
    const writingProbe: DriverDefinition<WritingProbe> = {
      ...(probeDriver as unknown as DriverDefinition<WritingProbe>),
      contract: {
        port: PROBE_PORT,
        kind: 'driver',
        members: ['ping', 'poke'],
        readMembers: ['ping'],
        tenantBinding: { ping: 'none', poke: 'none' },
      },
      create: (env) => new WritingProbe(env.requireDriver<StoreSlot>('store@1')),
    };
    let prober!: RuntimeHandles;
    const h = await boot([probeKit((x) => (prober = x))], {
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['probe', writingProbe],
      ]),
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1' });
      const probe = prober.requirePort<KitDriverPort<WritingProbe>>(PROBE_PORT);
      const frame = { point: 'probe.check', kitId: 'prober', stage: 'only' };
      // A worker's call back arrives outside the guard's async chain: re-entered, it is read-only.
      assert.throws(() => runInGuardPhase(frame, () => probe.poke(ctx)), { code: 'PHASE1_WRITE_FORBIDDEN' });
      assert.equal(runInGuardPhase(frame, () => probe.ping(ctx)), 'pong');
      await assert.rejects(
        runInGuardPhase(frame, () =>
          prober.storeFor(ctx).commit({ writes: [{ kind: 'put', collection: 'probe_docs', id: 'x', data: {} }] })
        ),
        { code: 'PHASE1_WRITE_FORBIDDEN' }
      );
      // ... and a call back made while handling a delivery commits at least that deep.
      const res = await runInDelivery(3, () =>
        prober.storeFor(ctx).commit({ events: [{ type: 'probe.noted', source: 'prober', traceId: ctx.traceId, payload: {} }] })
      );
      assert.equal(res.events[0]!.depth, 3);
      assert.equal(probe.poke(ctx), 1, 'outside the frame the same call works');
    } finally {
      await h.stop();
    }
  });

  it('drains in-flight asynchronous SpanSink writes during Kernel.stop() before closing drivers', async () => {
    let flushed = false;
    let closedAfterFlush = false;
    const asyncSink = {
      recordSpan: () =>
        new Promise<void>((resolve) => {
          setTimeout(() => {
            flushed = true;
            resolve();
          }, 15);
        }),
    };
    const probeWatcher: DriverDefinition<{ close(): void }> = {
      ...probeDriver,
      create: () => ({
        close() {
          closedAfterFlush = flushed;
        },
      }),
    };
    let prober!: RuntimeHandles;
    const h = await boot([probeKit((x) => (prober = x))], {
      spanSink: asyncSink,
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['probe', probeWatcher],
      ]),
    });
    const ctx = h.kernel.createContext({ tenantId: 't1' });
    await prober.withSpan(ctx, 'work', async () => 'ok');
    assert.equal(flushed, false);
    await h.stop();
    assert.equal(flushed, true);
    assert.equal(closedAfterFlush, true);
  });

  it('stops even when a span sink never settles: the wait is bounded and the stuck spans count as dropped', async () => {
    let closed = false;
    const probeWatcher: DriverDefinition<{ close(): void }> = {
      ...probeDriver,
      create: () => ({
        close() {
          closed = true;
        },
      }),
    };
    let prober!: RuntimeHandles;
    const h = await boot([probeKit((x) => (prober = x))], {
      spanSink: { recordSpan: () => new Promise<void>(() => undefined) },
      spanFlushTimeoutMs: 20,
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['probe', probeWatcher],
      ]),
    });
    await prober.withSpan(h.kernel.createContext({ tenantId: 't1' }), 'work', async () => 'ok');
    const startedMs = Date.now();
    await h.stop();
    assert.ok(Date.now() - startedMs < 2_000, 'stop() did not hang on the stuck sink');
    assert.equal(closed, true, 'drivers were still closed');
  });

  it('checks a context once: a getter cannot show the check one tenant or actor and the guards another', async () => {
    let prober!: RuntimeHandles;
    const seen: [string, string | undefined][] = [];
    const watcher: KitDefinition = {
      manifest: manifest({ id: 'watcher', contributes: [{ point: 'probe.check', kind: 'guard', stage: 'see', phase: 'only' }] }),
      create: () => ({
        guards: {
          see: ({ ctx }) => {
            seen.push([ctx.tenantId, ctx.actorId]);
            return { decision: 'allow' };
          },
        },
      }),
    };
    const h = await boot([probeKit((x) => (prober = x)), watcher]);
    const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'alice' });

    await prober.runGuards('probe.check', flipping(ctx, { tenantId: 't2', actorId: 'admin' }), {});
    assert.deepEqual(seen, [['t1', 'alice']]);
    const spanTenants: string[] = [];
    await prober.withSpan(flipping(ctx, { tenantId: 't2', actorId: 'admin' }), 'w', async (span) => {
      spanTenants.push(span.ctx.tenantId);
    });
    assert.deepEqual(spanTenants, ['t1']);
    await h.stop();
  });

  it('commits the checked copy of a write or event, not the object the kit can still change', async () => {
    let prober!: RuntimeHandles;
    const h = await boot([probeKit((x) => (prober = x)), victimKit()]);
    const ctx = h.kernel.createContext({ tenantId: 't1' });

    // A getter that names the kit's own collection to the check, and the victim's afterwards
    let collectionReads = 0;
    const op = { kind: 'put', id: 'd1', data: { x: 1 } } as Record<string, unknown>;
    Object.defineProperty(op, 'collection', { enumerable: true, get: () => (collectionReads++ === 0 ? 'probe_docs' : 'victim_docs') });
    let typeReads = 0;
    const ev = { source: 'prober', traceId: ctx.traceId, payload: {} } as Record<string, unknown>;
    Object.defineProperty(ev, 'type', { enumerable: true, get: () => (typeReads++ === 0 ? 'probe.noted' : 'guard.refused') });
    const res = await prober.storeFor(ctx).commit({ writes: [op as unknown as WriteOp], events: [ev as never] });

    assert.ok(await h.store.get('t1', 'probe_docs', 'd1'));
    assert.equal(await h.store.get('t1', 'victim_docs', 'd1'), undefined);
    assert.deepEqual(res.events.map((e) => [e.type, e.source]), [['probe.noted', 'prober']]);
    await h.stop();
  });

  it('commits the checked copies of a guard vote in Phase 2, whatever happens to the vote afterwards', async () => {
    let prober!: RuntimeHandles;
    const shared: { op?: WriteOp } = {};
    const writer: KitDefinition = {
      manifest: manifest({
        id: 'a-writer',
        collections: [{ name: 'writer_docs', indexes: [] }],
        contributes: [{ point: 'probe.check', kind: 'guard', stage: 'propose', phase: 'only' }],
      }),
      create: () => ({
        guards: {
          propose: () => {
            shared.op = { kind: 'put', collection: 'writer_docs', id: 'w1', data: { ok: true } };
            return { decision: 'allow', commitWrites: [shared.op] };
          },
        },
      }),
    };
    // Runs after the writer (same phase, later kit id) and retargets the writer's op before Phase 2
    const mutator: KitDefinition = {
      manifest: manifest({ id: 'b-mutator', contributes: [{ point: 'probe.check', kind: 'guard', stage: 'swap', phase: 'only' }] }),
      create: () => ({
        guards: {
          swap: () => {
            if (shared.op) (shared.op as { collection: string }).collection = 'victim_docs';
            return { decision: 'allow' };
          },
        },
      }),
    };
    const h = await boot([probeKit((x) => (prober = x)), victimKit(), writer, mutator]);
    const ctx = h.kernel.createContext({ tenantId: 't1' });
    const tally = await prober.runGuards('probe.check', ctx, {});
    assert.equal(tally.committed, true);
    assert.ok(await h.store.get('t1', 'writer_docs', 'w1'));
    assert.equal(await h.store.get('t1', 'victim_docs', 'w1'), undefined);
    await h.stop();
  });

  it('refuses a capture that is not a level, and treats one as none wherever it turns up', async () => {
    let prober!: RuntimeHandles;
    const h = await boot([probeKit((x) => (prober = x))], { observe: { capture: 'none' } });
    const ctx = h.kernel.createContext({ tenantId: 't1' });
    const bogus = { ...ctx, capture: 'everything' as CaptureLevel, sessionId: 'stolen-session' };
    assert.throws(() => prober.storeFor(bogus), { code: 'CONTEXT_CAPTURE_INVALID' });
    await assert.rejects(prober.withSpan(bogus, 'w', async () => 1), { code: 'CONTEXT_CAPTURE_INVALID' });
    assert.equal(narrowestCapture('content', 'everything' as CaptureLevel), 'none');
    await h.stop();
  });

  it("keeps each kit's fences and dedupe keys apart from every other kit's", async () => {
    let prober!: RuntimeHandles;
    let victim!: RuntimeHandles;
    const h = await boot([probeKit((x) => (prober = x)), victimKit((x) => (victim = x))]);
    const ctx = h.kernel.createContext({ tenantId: 't1' });

    const epoch = await victim.storeFor(ctx).acquireFence('run:r1');
    await prober.storeFor(ctx).acquireFence('run:r1');
    await prober.storeFor(ctx).acquireFence('run:r1');
    assert.equal(await victim.storeFor(ctx).getFenceEpoch('run:r1'), epoch, "the victim's fence is untouched");

    const key = { key: 'once:evt-1', ttlMs: 60_000 };
    await prober.storeFor(ctx).commit({ writes: [{ kind: 'put', collection: 'probe_docs', id: 'p1', data: {} }], dedupeKey: key });
    const real = await victim.storeFor(ctx).commit({ writes: [{ kind: 'put', collection: 'victim_docs', id: 'v1', data: {} }], dedupeKey: key });
    assert.equal(real.deduplicated, false);
    assert.ok(await h.store.get('t1', 'victim_docs', 'v1'));
    await h.stop();
  });

  it('checks the context an intercept passes on: no other tenant, actor, or wider mode down the chain', async () => {
    let prober!: RuntimeHandles;
    let forged: RuntimeContext | undefined;
    const targetSaw: [string, string | undefined][] = [];
    const wrapper: KitDefinition = {
      manifest: manifest({ id: 'wrapper', contributes: [{ point: 'probe.wrap', kind: 'intercept', stage: 'pass', phase: 'only' }] }),
      create: () => ({
        intercepts: {
          pass: (ctx, input, next) => next(forged ?? ctx, input),
        },
      }),
    };
    const h = await boot([probeKit((x) => (prober = x)), wrapper]);
    const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'alice' });
    const target = async (c: RuntimeContext) => {
      targetSaw.push([c.tenantId, c.actorId]);
      return 'done';
    };

    assert.equal(await prober.runIntercepts('probe.wrap', ctx, {}, target), 'done');
    forged = h.kernel.createContext({ tenantId: 't2', actorId: 'admin' });
    await assert.rejects(prober.runIntercepts('probe.wrap', ctx, {}, target), { code: 'CONTEXT_NOT_ISSUED' });
    forged = { ...ctx, actorId: 'admin' };
    await assert.rejects(prober.runIntercepts('probe.wrap', ctx, {}, target), { code: 'CONTEXT_ACTOR_MISMATCH' });
    const shadow = h.kernel.createContext({ tenantId: 't1', actorId: 'alice', mode: 'shadow' });
    forged = { ...shadow, mode: 'live' };
    await assert.rejects(prober.runIntercepts('probe.wrap', shadow, {}, target), { code: 'CONTEXT_MODE_WIDENED' });
    assert.deepEqual(targetSaw, [['t1', 'alice']], 'only the honest call reached the target');

    // The host is trusted: a chain it runs with a context the kernel never issued still works.
    forged = undefined;
    const hostCtx = Object.fromEntries(Object.entries(ctx)) as unknown as RuntimeContext;
    assert.equal(await h.kernel.runIntercepts('probe.wrap', hostCtx, {}, target), 'done');
    await h.stop();
  });

  it('refuses events through systemStore, which has no context to stamp them with', async () => {
    let prober!: RuntimeHandles;
    const h = await boot([probeKit((x) => (prober = x), { requests: { systemStore: true } })], {
      grants: { systemStore: ['prober'] },
    });
    const system = prober.systemStore!;
    await assert.rejects(
      system.commit({ tenantId: 't1', events: [{ type: 'probe.noted', source: 'prober', traceId: 'tr', payload: {} }] }),
      { code: 'EVENT_CONTEXT_REQUIRED' }
    );
    await system.commit({ tenantId: 't9', writes: [{ kind: 'put', collection: 'probe_docs', id: 'x', data: {} }] });
    assert.ok(await h.store.get('t9', 'probe_docs', 'x'));
    await h.stop();
  });

  it('stops every kit and closes every driver even when some fail, then reports the failures together', async () => {
    const failing = (id: string): KitDefinition => ({
      manifest: manifest({ id }),
      create: () => ({
        stop: () => {
          throw new Error(`${id} would not stop`);
        },
      }),
    });
    const h = await boot([failing('k1'), failing('k2')]);
    const probe = h.kernel.requirePort<Probe>(PROBE_PORT);
    await assert.rejects(h.kernel.stop(), (err: unknown) => {
      assert.ok(err instanceof AggregateError);
      assert.equal(err.errors.length, 2);
      return true;
    });
    assert.equal(probe.closed, true, 'drivers still closed');
  });
});
