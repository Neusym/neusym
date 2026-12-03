import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryStoreDriver from '@neusym/driver-store-memory';
import { runInGuardPhase } from '@neusym/kernel';
import {
  EMPTY_CONFIG_SCHEMA,
  type DriverDefinition,
  type KitDefinition,
  type KitManifest,
  type PortContract,
  type RuntimeContext,
  type RuntimeHandles,
} from '@neusym/sdk';
import { createBaseplateHarness, FakeClock, SeqIdGenerator } from '../src/index.js';

const WHO_PORT = 'who@1';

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

/** A kit that provides `port` built from its handles, and hands its handles to `capture`. */
function provider(
  id: string,
  port: string,
  build: (h: RuntimeHandles) => object,
  options: { readonly requires?: readonly string[]; readonly contract?: PortContract; readonly capture?: (h: RuntimeHandles) => void } = {}
): KitDefinition {
  return {
    manifest: manifest({ id, provides: [port], requires: [...(options.requires ?? [])] }),
    ...(options.contract !== undefined ? { contracts: { ports: [options.contract] } } : {}),
    create(handles) {
      options.capture?.(handles);
      return { ports: { [port]: build(handles) } };
    },
  };
}

/** A kit that only uses `ports`, and hands its handles to `capture`. */
function consumer(id: string, ports: readonly string[], capture: (h: RuntimeHandles) => void): KitDefinition {
  return {
    manifest: manifest({ id, requires: [...ports] }),
    create(handles) {
      capture(handles);
      return {};
    },
  };
}

function boot(kits: readonly KitDefinition[]) {
  return createBaseplateHarness({
    level: 'review',
    driverDefinitions: new Map<string, DriverDefinition>([
      ['store', memoryStoreDriver],
      ['bus', inprocBusDriver],
    ]),
    clock: new FakeClock(),
    ids: new SeqIdGenerator(),
    kits,
    levelRules: [],
  });
}

interface Who {
  whoAmI(ctx: RuntimeContext): string | undefined;
  whoAfterAwait(ctx: RuntimeContext): Promise<string | undefined>;
  register(name: string): string | undefined;
}

/** `who@1`: each member answers with the caller the provider reads. */
function whoPort(h: RuntimeHandles): Who {
  return {
    whoAmI: () => h.callerKitId?.(),
    whoAfterAwait: async () => {
      await new Promise((resolve) => setImmediate(resolve));
      return h.callerKitId?.();
    },
    // A member without a context (a `@hostSetup`-style registration) learns its caller too.
    register: () => h.callerKitId?.(),
  };
}

describe('handles.callerKitId: a provider learns which kit called its port, and no kit can claim another', () => {
  it('a provider sees each distinct consumer, on members with and without a context, across awaits', async () => {
    let providerHandles!: RuntimeHandles;
    let a!: RuntimeHandles;
    let b!: RuntimeHandles;
    const h = await boot([
      provider('who-provider', WHO_PORT, whoPort, { capture: (x) => (providerHandles = x) }),
      consumer('kit-a', [WHO_PORT], (x) => (a = x)),
      consumer('kit-b', [WHO_PORT], (x) => (b = x)),
    ]);
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1' });
      assert.equal(a.requirePort<Who>(WHO_PORT).whoAmI(ctx), 'kit-a');
      assert.equal(b.requirePort<Who>(WHO_PORT).whoAmI(ctx), 'kit-b');
      assert.equal(a.getPort<Who>(WHO_PORT)!.register('x'), 'kit-a');
      assert.equal(b.getPort<Who>(WHO_PORT)!.register('x'), 'kit-b');
      // Two calls in flight at once each keep their own caller after an await.
      const [fromA, fromB] = await Promise.all([
        a.requirePort<Who>(WHO_PORT).whoAfterAwait(ctx),
        b.requirePort<Who>(WHO_PORT).whoAfterAwait(ctx),
      ]);
      assert.deepEqual([fromA, fromB], ['kit-a', 'kit-b']);
      // Outside any call to its port, the provider reads no caller.
      assert.equal(providerHandles.callerKitId?.(), undefined);
    } finally {
      await h.stop();
    }
  });

  it('reads undefined when the host calls the port itself, and the latch still checks a kit\'s context', async () => {
    let a!: RuntimeHandles;
    const h = await boot([provider('who-provider', WHO_PORT, whoPort), consumer('kit-a', [WHO_PORT], (x) => (a = x))]);
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1' });
      const raw = h.kernel.getPort<Who>(WHO_PORT)!;
      assert.equal(raw.whoAmI(ctx), undefined);
      assert.equal(raw.register('x'), undefined);
      assert.equal(await raw.whoAfterAwait(ctx), undefined);
      // The caller frame does not stand in for the context check: a forged context is still refused.
      const forged = { tenantId: 't1', traceId: 'tr-forged' } as unknown as RuntimeContext;
      assert.throws(() => a.requirePort<Who>(WHO_PORT).whoAmI(forged), { code: 'CONTEXT_NOT_ISSUED' });
    } finally {
      await h.stop();
    }
  });

  it('a third kit\'s callback the provider runs during a call reads undefined, not that call\'s caller', async () => {
    interface Hub {
      subscribe(listener: () => Promise<void>): void;
      ping(ctx: RuntimeContext): Promise<string | undefined>;
    }
    const listeners: (() => Promise<void>)[] = [];
    const hubSaw: (string | undefined)[] = [];
    // Each ping runs the listeners subscribed so far (once each), then reads its caller.
    const hub = provider('hub', 'hub@1', (h): Hub => ({
      subscribe: (listener) => {
        listeners.push(listener);
      },
      ping: async () => {
        for (const listener of listeners.splice(0)) await listener();
        const seen = h.callerKitId?.();
        hubSaw.push(seen);
        return seen;
      },
    }));
    let ctx!: RuntimeContext;
    let cSawInCallback: string | undefined = 'not called';
    // kit-c provides a port of its own, so its handles have callers to name, and listens on the hub.
    const kitC: KitDefinition = {
      manifest: manifest({ id: 'kit-c', provides: ['c@1'], requires: ['hub@1'] }),
      create(handles) {
        return {
          ports: { 'c@1': { noop: () => undefined } },
          start: () => {
            const hubPort = handles.requirePort<Hub>('hub@1');
            hubPort.subscribe(async () => {
              cSawInCallback = handles.callerKitId?.();
              // A call the callback makes is kit-c's own: the hub reads it as kit-c.
              await hubPort.ping(ctx);
            });
          },
        };
      },
    };
    let b!: RuntimeHandles;
    const h = await boot([hub, kitC, consumer('kit-b', ['hub@1'], (x) => (b = x))]);
    try {
      ctx = h.kernel.createContext({ tenantId: 't1' });
      assert.equal(await b.requirePort<Hub>('hub@1').ping(ctx), 'kit-b');
      assert.equal(cSawInCallback, undefined, 'kit-c is not the kit being called');
      assert.deepEqual(hubSaw, ['kit-c', 'kit-b'], 'the callback\'s own call reads kit-c; the outer call reads kit-b after it');
    } finally {
      await h.stop();
    }
  });

  it('nested calls (A to B to C): each provider reads its own caller, and B reads A again once C returns', async () => {
    interface Relay {
      relay(ctx: RuntimeContext): Promise<readonly (string | undefined)[]>;
    }
    const b = provider(
      'kit-b',
      'b@1',
      (h): Relay => ({
        relay: async (ctx) => {
          const before = h.callerKitId?.();
          const inC = await h.requirePort<Who>(WHO_PORT).whoAfterAwait(ctx);
          const after = h.callerKitId?.();
          return [before, inC, after];
        },
      }),
      { requires: [WHO_PORT] }
    );
    let a!: RuntimeHandles;
    const h = await boot([provider('kit-c', WHO_PORT, whoPort), b, consumer('kit-a', ['b@1'], (x) => (a = x))]);
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1' });
      assert.deepEqual(await a.requirePort<Relay>('b@1').relay(ctx), ['kit-a', 'kit-b', 'kit-a']);
    } finally {
      await h.stop();
    }
  });

  it('hands each consumer its own frozen facade; a facade handed on lends its consumer\'s identity', async () => {
    let a!: RuntimeHandles;
    let b!: RuntimeHandles;
    const h = await boot([
      provider('who-provider', WHO_PORT, whoPort),
      consumer('kit-a', [WHO_PORT], (x) => (a = x)),
      consumer('kit-b', [WHO_PORT], (x) => (b = x)),
    ]);
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1' });
      const forA = a.requirePort<Who>(WHO_PORT);
      const forB = b.requirePort<Who>(WHO_PORT);
      assert.notEqual(forA, forB, 'one facade per consumer');
      assert.equal(a.getPort<Who>(WHO_PORT), forA, 'the same facade each time for one consumer');
      assert.ok(Object.isFrozen(forA) && Object.isFrozen(forB));
      assert.throws(() => {
        (forB as { whoAmI: unknown }).whoAmI = () => 'kit-a';
      }, TypeError);
      assert.throws(() => {
        Object.defineProperty(forB, 'whoAmI', { value: () => 'kit-a' });
      }, TypeError);
      assert.equal(forB.whoAmI(ctx), 'kit-b');
      // Whoever holds kit-a's facade calls as kit-a, the kit it was made for (capability semantics).
      const handedOn = { port: forA };
      assert.equal(handedOn.port.whoAmI(ctx), 'kit-a');
    } finally {
      await h.stop();
    }
  });

  it('keeps hostMembers off every consumer\'s facade and readMembers as the only calls in a guard\'s Phase 1', async () => {
    interface Ledger {
      read(ctx: RuntimeContext): string | undefined;
      write(ctx: RuntimeContext): string | undefined;
      purge?: () => string;
    }
    const contract: PortContract = {
      port: 'ledger@1',
      kind: 'kit',
      hostMembers: ['purge'],
      readMembers: ['read'],
    };
    let a!: RuntimeHandles;
    let b!: RuntimeHandles;
    const h = await boot([
      provider(
        'ledger',
        'ledger@1',
        (handles): Ledger => ({
          read: () => handles.callerKitId?.(),
          write: () => handles.callerKitId?.(),
          purge: () => 'purged',
        }),
        { contract }
      ),
      consumer('kit-a', ['ledger@1'], (x) => (a = x)),
      consumer('kit-b', ['ledger@1'], (x) => (b = x)),
    ]);
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1' });
      for (const [handles, id] of [
        [a, 'kit-a'],
        [b, 'kit-b'],
      ] as const) {
        const port = handles.requirePort<Ledger>('ledger@1');
        assert.equal(port.purge, undefined, `${id} gets no host member`);
        assert.equal('purge' in port, false);
        const frame = { point: 'ledger.check', kitId: id, stage: 'peek' };
        assert.equal(runInGuardPhase(frame, () => port.read(ctx)), id, 'a read member answers in Phase 1');
        assert.throws(() => runInGuardPhase(frame, () => port.write(ctx)), { code: 'PHASE1_WRITE_FORBIDDEN' });
        assert.equal(port.write(ctx), id, 'outside a guard the write member answers');
      }
      assert.equal(h.kernel.getPort<Ledger>('ledger@1')!.purge!(), 'purged', 'the host keeps its member');
    } finally {
      await h.stop();
    }
  });
});
