import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryStoreDriver, { createMemoryStore } from '@neusym/driver-store-memory';
import type { DeliveryIssue } from '@neusym/kernel';
import {
  EMPTY_CONFIG_SCHEMA,
  EVENT_BUS_DEAD_LETTERED,
  type BusSlot,
  type BusWatchOptions,
  type DriverDefinition,
  type KitDefinition,
  type KitManifest,
  type RuntimeContext,
  type RuntimeHandles,
  type StoreSlot,
} from '@neusym/sdk';
import { createBaseplateHarness, FakeClock, SeqIdGenerator, type BaseplateHarnessOptions } from '../src/index.js';

const EVENTS = [
  { type: 'job.requested' },
  { type: 'job.relayed' },
  { type: 'job.checked' },
  { type: 'ping.loop' },
];
const POINTS = [{ point: 'job.check', phases: { guard: ['only'] } }];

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

/** Publishes `job.requested` and runs `job.check`; hands its handles to the test. */
function originKit(capture: (h: RuntimeHandles) => void): KitDefinition {
  return {
    manifest: manifest({ id: 'origin', runs: ['job.check'], events: { publishes: ['job.requested'], listens: [] } }),
    create(handles) {
      capture(handles);
      return {};
    },
  };
}

/** Turns every `job.requested` into a `job.relayed`, keeping the context it was handed. */
function relayKit(seen: RuntimeContext[]): KitDefinition {
  return {
    manifest: manifest({ id: 'relay', events: { publishes: ['job.relayed'], listens: ['job.requested'] } }),
    create(handles) {
      return {
        events: {
          'job.requested': async (ev, ctx) => {
            seen.push(ctx);
            await handles.storeFor(ctx).commit({
              events: [{ type: 'job.relayed', source: 'relay', traceId: ctx.traceId, payload: { from: ev.id } }],
            });
          },
        },
      };
    },
  };
}

function sinkKit(seen: string[], delivery?: KitManifest['events']['delivery']): KitDefinition {
  return {
    manifest: manifest({
      id: 'sink',
      events: { publishes: [], listens: ['job.relayed', 'job.requested'], ...(delivery ? { delivery } : {}) },
    }),
    create() {
      const record = (ev: { type: string; payload: unknown }) => {
        seen.push(`${ev.type}:${(ev.payload as { name?: string }).name ?? ''}`);
      };
      return { events: { 'job.relayed': record, 'job.requested': record } };
    },
  };
}

/** Answers every `ping.loop` with another one: an event loop. */
function loopKit(capture: (h: RuntimeHandles) => void = () => undefined): KitDefinition {
  return {
    manifest: manifest({
      id: 'loop',
      events: {
        publishes: ['ping.loop'],
        listens: ['ping.loop'],
        delivery: { onFailure: 'dead-letter', maxAttempts: 1 },
      },
    }),
    create(handles) {
      capture(handles);
      return {
        events: {
          'ping.loop': async (_ev, ctx) => {
            await handles.storeFor(ctx).commit({
              events: [{ type: 'ping.loop', source: 'loop', traceId: ctx.traceId, payload: {} }],
            });
          },
        },
      };
    },
  };
}

/** Starts the loop from outside any delivery (depth 0). */
async function startLoop(loop: RuntimeHandles, ctx: RuntimeContext): Promise<void> {
  await loop.storeFor(ctx).commit({ events: [{ type: 'ping.loop', source: 'loop', traceId: ctx.traceId, payload: {} }] });
}

/** Its guard proposes an event, committed in guard Phase 2. */
const checkerKit: KitDefinition = {
  manifest: manifest({
    id: 'checker',
    contributes: [{ point: 'job.check', kind: 'guard', stage: 'note', phase: 'only' }],
    events: { publishes: ['job.checked'], listens: [] },
  }),
  create() {
    return {
      guards: {
        note: ({ ctx }) => ({
          decision: 'allow',
          commitEvents: [{ type: 'job.checked', source: 'checker', traceId: ctx.traceId, payload: {} }],
        }),
      },
    };
  },
};

function boot(kits: readonly KitDefinition[], options: Partial<BaseplateHarnessOptions> & { store?: StoreSlot } = {}) {
  const { store, ...rest } = options;
  return createBaseplateHarness({
    level: 'review',
    driverDefinitions: new Map<string, DriverDefinition>([
      ['store', store ? { manifest: memoryStoreDriver.manifest, contract: memoryStoreDriver.contract, create: () => store } : memoryStoreDriver],
      ['bus', inprocBusDriver],
    ]),
    clock: new FakeClock(),
    ids: new SeqIdGenerator(),
    kits,
    contracts: { events: EVENTS, points: POINTS },
    levelRules: [],
    ...rest,
  });
}

describe('Kernel event backbone: who and what caused every event, loop limits, delivery options', () => {
  it('stamps actor, cause and depth along a chain of handlers, and reads the chain back by cause', async () => {
    let origin!: RuntimeHandles;
    const relayed: RuntimeContext[] = [];
    const sunk: string[] = [];
    const h = await boot([originKit((x) => (origin = x)), relayKit(relayed), sinkKit(sunk), checkerKit]);
    const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });

    const committed = await origin.storeFor(ctx).commit({
      events: [{ type: 'job.requested', source: 'origin', traceId: ctx.traceId, payload: { name: 'a' } }],
    });
    const request = committed.events[0]!;
    assert.deepEqual([request.actorId, request.causationId, request.depth], ['u1', undefined, 0]);

    const report = await h.kernel.drainEvents('t1');
    assert.equal(report.failed, 0);
    // The sink listens to both; the relayed event reaches it in the same drain
    assert.deepEqual(sunk, ['job.requested:a', 'job.relayed:']);

    const handled = relayed[0]!;
    assert.deepEqual([handled.actorId, handled.causationId, handled.eventDepth], ['u1', request.id, 1]);
    const caused = await h.kernel.readEvents('t1', { causationId: request.id });
    assert.deepEqual(
      caused.map((e) => [e.type, e.actorId, e.causationId, e.depth, e.traceId]),
      [['job.relayed', 'u1', request.id, 1, ctx.traceId]]
    );

    // Guard Phase 2 events carry the same stamps as a kit's own commits
    const tally = await origin.runGuards('job.check', handled, {});
    assert.equal(tally.committed, true);
    const [checked] = await h.kernel.readEvents('t1', { types: ['job.checked'] });
    assert.deepEqual([checked?.actorId, checked?.causationId, checked?.depth], ['u1', request.id, 1]);

    assert.deepEqual(await h.kernel.readEvents('t2'), []);
    await h.stop();
  });

  it('binds actor, cause and depth to the context: a copy cannot change them', async () => {
    let origin!: RuntimeHandles;
    const h = await boot([originKit((x) => (origin = x))]);
    const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });

    assert.throws(() => origin.storeFor({ ...ctx, actorId: 'admin' }), { code: 'CONTEXT_ACTOR_MISMATCH' });
    assert.throws(() => origin.storeFor({ ...ctx, actorId: undefined }), { code: 'CONTEXT_ACTOR_MISMATCH' });

    // Cause and depth come from the kernel's record of the context, not from its fields
    const forged = { ...ctx, causationId: 'evt-forged', eventDepth: 0 };
    const res = await origin.storeFor({ ...forged, eventDepth: 99 }).commit({
      events: [{ type: 'job.requested', source: 'origin', traceId: ctx.traceId, payload: {} }],
    });
    assert.deepEqual([res.events[0]!.causationId, res.events[0]!.depth], [undefined, 0]);

    // A host resuming work an event started restores its cause and depth explicitly
    const resumed = h.kernel.createContext({ tenantId: 't1', actorId: 'u1', causationId: 'evt-1', eventDepth: 2 });
    const later = await origin.storeFor(resumed).commit({
      events: [{ type: 'job.requested', source: 'origin', traceId: resumed.traceId, payload: {} }],
    });
    assert.deepEqual([later.events[0]!.causationId, later.events[0]!.depth], ['evt-1', 2]);
    assert.throws(() => h.kernel.createContext({ tenantId: 't1', eventDepth: -1 }), /non-negative integer/);
    await h.stop();
  });

  it('binds the mode: live work may move to shadow, a shadow copy never back to live', async () => {
    let origin!: RuntimeHandles;
    const h = await boot([originKit((x) => (origin = x))]);
    const emit = (c: RuntimeContext) =>
      origin.storeFor(c).commit({ events: [{ type: 'job.requested', source: 'origin', traceId: c.traceId, payload: {} }] });

    // Narrowing a live context to shadow (as a replay does) is allowed and stamped on its events
    const live = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
    const narrowed = await emit({ ...live, mode: 'shadow' });
    assert.equal(narrowed.events[0]!.mode, 'shadow');

    // A context issued in shadow cannot be copied back to live, or into another mode
    const shadow = h.kernel.createContext({ tenantId: 't1', actorId: 'u1', mode: 'shadow' });
    assert.throws(() => origin.storeFor({ ...shadow, mode: 'live' }), { code: 'CONTEXT_MODE_WIDENED' });
    assert.throws(() => origin.storeFor({ ...shadow, mode: 'simulation' }), { code: 'CONTEXT_MODE_WIDENED' });
    await assert.rejects(origin.withSpan({ ...shadow, mode: 'live' }, 'w', async () => 1), { code: 'CONTEXT_MODE_WIDENED' });
    await assert.rejects(origin.runGuards('job.check', { ...shadow, mode: 'live' }, {}), { code: 'CONTEXT_MODE_WIDENED' });

    // Shadow work's own events keep the mode it was issued in
    const kept = await emit(shadow);
    assert.equal(kept.events[0]!.mode, 'shadow');
    await h.stop();
  });

  it('hands issueContext only to a kit the workspace granted contextIssuer, restoring actor, cause and depth', async () => {
    let worker!: RuntimeHandles;
    let origin!: RuntimeHandles;
    const workerKit: KitDefinition = {
      manifest: manifest({ id: 'worker', requests: { contextIssuer: true } }),
      create(handles) {
        worker = handles;
        return {};
      },
    };
    const h = await boot([originKit((x) => (origin = x)), workerKit], { grants: { contextIssuer: ['worker'] } });
    assert.equal(origin.issueContext, undefined);
    const resumed = worker.issueContext!({ tenantId: 't9', actorId: 'u1', causationId: 'evt-7', eventDepth: 3 });
    // A context the kernel issued: any kit can use it, and its events continue the chain
    const res = await origin.storeFor(resumed).commit({
      events: [{ type: 'job.requested', source: 'origin', traceId: resumed.traceId, payload: {} }],
    });
    assert.deepEqual(
      [res.events[0]!.tenantId, res.events[0]!.actorId, res.events[0]!.causationId, res.events[0]!.depth],
      ['t9', 'u1', 'evt-7', 3]
    );
    await h.stop();
  });

  it('stops an event loop at maxEventDepth: the commit past the limit fails and is dead-lettered', async () => {
    let loop!: RuntimeHandles;
    const h = await boot([loopKit((x) => (loop = x))], { maxEventDepth: 3 });
    await startLoop(loop, h.kernel.createContext({ tenantId: 't1' }));

    const report = await h.kernel.drainEvents('t1');
    const loops = await h.kernel.readEvents('t1', { types: ['ping.loop'] });
    assert.deepEqual(
      loops.map((e) => e.depth),
      [0, 1, 2, 3]
    );
    assert.equal(report.failed, 1);
    assert.equal(report.failures?.[0]?.deadLettered, true);
    assert.match(report.failures?.[0]?.message ?? '', /limit is 3/);
    const failures = await h.kernel.listDeliveryFailures('t1');
    assert.deepEqual(
      failures.map((f) => [f.consumerId, f.status, f.seq]),
      [['kit:loop', 'dead_lettered', loops[3]!.seq]]
    );
    // Quiet afterwards: the loop is over
    assert.equal((await h.kernel.drainEvents('t1')).delivered, 0);
    await h.stop();
  });

  it('event chain anchors: each resume continues one hop below the anchor, until its budget is spent', async () => {
    let loop!: RuntimeHandles;
    let anchorId = '';
    // Like loopKit, but every hop commits from the anchor taken before the loop started.
    const anchoredLoop: KitDefinition = {
      manifest: manifest({
        id: 'loop',
        events: { publishes: ['ping.loop'], listens: ['ping.loop'], delivery: { onFailure: 'dead-letter', maxAttempts: 1 } },
      }),
      create(handles) {
        loop = handles;
        return {
          events: {
            'ping.loop': async (_ev, ctx) => {
              await handles.eventChains!.resume(ctx, anchorId, (c) =>
                handles.storeFor(c).commit({ events: [{ type: 'ping.loop', source: 'loop', traceId: c.traceId, payload: {} }] })
              );
            },
          },
        };
      },
    };
    const h = await boot([anchoredLoop], { maxEventDepth: 3 });
    const root = h.kernel.createContext({ tenantId: 't1' });
    await assert.rejects(() => loop.eventChains!.anchor(root, { budget: 0 }), (e: { code?: string }) => e.code === 'EVENT_CHAIN_ANCHOR_INVALID');
    await assert.rejects(() => loop.eventChains!.anchor(root, { budget: 1001 }), (e: { code?: string }) => e.code === 'EVENT_CHAIN_ANCHOR_INVALID');
    anchorId = await loop.eventChains!.anchor(root, { budget: 5 });
    await startLoop(loop, root);

    const report = await h.kernel.drainEvents('t1');
    const loops = await h.kernel.readEvents('t1', { types: ['ping.loop'] });
    // Past the limit of 3 hops, five times over, each at one hop below the anchor; then the budget is spent.
    assert.deepEqual(
      loops.map((e) => e.depth),
      [0, 1, 1, 1, 1, 1]
    );
    assert.equal(report.failed, 1);
    assert.match(report.failures?.[0]?.message ?? '', /whole budget/);
    // Another tenant has no such anchor.
    await assert.rejects(
      () => loop.eventChains!.resume(h.kernel.createContext({ tenantId: 't2' }), anchorId, async () => undefined),
      (e: { code?: string }) => e.code === 'EVENT_CHAIN_ANCHOR_NOT_FOUND'
    );
    await h.stop();
  });

  it('event chain anchors: only the anchoring kit resumes one, and a context kept from a resume is as deep as the work using it', async () => {
    let origin!: RuntimeHandles;
    let resumer!: RuntimeHandles;
    let anchorId = '';
    const resumerKit: KitDefinition = {
      manifest: manifest({ id: 'resumer', events: { publishes: ['job.relayed'], listens: ['job.requested'] } }),
      create(handles) {
        resumer = handles;
        return {
          events: {
            'job.requested': async (_ev, ctx) => {
              let kept!: RuntimeContext;
              await handles.eventChains!.resume(ctx, anchorId, async (c) => {
                kept = c;
                await handles.storeFor(c).commit({ events: [{ type: 'job.relayed', source: 'resumer', traceId: c.traceId, payload: { inside: true } }] });
              });
              await handles.storeFor(kept).commit({ events: [{ type: 'job.relayed', source: 'resumer', traceId: kept.traceId, payload: { inside: false } }] });
            },
          },
        };
      },
    };
    const h = await boot([originKit((x) => (origin = x)), resumerKit]);
    anchorId = await resumer.eventChains!.anchor(h.kernel.createContext({ tenantId: 't1' }), { budget: 3 });
    // Another kit cannot use it.
    await assert.rejects(
      () => origin.eventChains!.resume(h.kernel.createContext({ tenantId: 't1' }), anchorId, async () => undefined),
      (e: { code?: string }) => e.code === 'EVENT_CHAIN_ANCHOR_NOT_FOUND'
    );
    // The request comes from work already 4 hops deep, so the handler runs 5 deep.
    const deep = h.kernel.createContext({ tenantId: 't1', eventDepth: 4 });
    await origin.storeFor(deep).commit({ events: [{ type: 'job.requested', source: 'origin', traceId: deep.traceId, payload: {} }] });
    await h.kernel.drainEvents('t1');
    const relayed = await h.kernel.readEvents('t1', { types: ['job.relayed'] });
    assert.deepEqual(
      relayed.map((e) => [(e.payload as { inside: boolean }).inside, e.depth]),
      [
        [true, 1],
        [false, 5],
      ]
    );
    await h.stop();
  });

  it('review #6: a handler committing through an older, shallower context still extends its chain', async () => {
    let loop!: RuntimeHandles;
    let rootCtx!: RuntimeContext;
    // Like loopKit, but every hop commits through the root context it cached, not the delivery's.
    const cachingLoop: KitDefinition = {
      manifest: manifest({
        id: 'loop',
        events: {
          publishes: ['ping.loop'],
          listens: ['ping.loop'],
          delivery: { onFailure: 'dead-letter', maxAttempts: 1 },
        },
      }),
      create(handles) {
        loop = handles;
        return {
          events: {
            'ping.loop': async () => {
              // Detached work started by the handler is still part of its delivery.
              await new Promise<void>((resolve) => setImmediate(resolve));
              await handles.storeFor(rootCtx).commit({
                events: [{ type: 'ping.loop', source: 'loop', traceId: rootCtx.traceId, payload: {} }],
              });
            },
          },
        };
      },
    };
    const h = await boot([cachingLoop], { maxEventDepth: 3 });
    rootCtx = h.kernel.createContext({ tenantId: 't1' });
    await startLoop(loop, rootCtx);
    const report = await h.kernel.drainEvents('t1');
    const loops = await h.kernel.readEvents('t1', { types: ['ping.loop'] });
    assert.deepEqual(
      loops.map((e) => e.depth),
      [0, 1, 2, 3]
    );
    assert.equal(report.failed, 1);
    assert.match(report.failures?.[0]?.message ?? '', /limit is 3/);
    // Outside any delivery the root context commits at its own depth again.
    await startLoop(loop, rootCtx);
    assert.equal((await h.kernel.readEvents('t1', { types: ['ping.loop'] })).at(-1)?.depth, 0);
    await h.stop();
  });

  it('redelivers dead-lettered events once the cause is fixed, through the same kernel-issued context', async () => {
    let origin!: RuntimeHandles;
    let broken = true;
    const handled: RuntimeContext[] = [];
    const flaky: KitDefinition = {
      manifest: manifest({
        id: 'flaky',
        events: { publishes: [], listens: ['job.requested'], delivery: { onFailure: 'dead-letter', maxAttempts: 1 } },
      }),
      create() {
        return {
          events: {
            'job.requested': (_ev, ctx) => {
              if (broken) throw new Error('downstream is down');
              handled.push(ctx);
            },
          },
        };
      },
    };
    const h = await boot([originKit((x) => (origin = x)), flaky]);
    const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
    const res = await origin.storeFor(ctx).commit({
      events: [{ type: 'job.requested', source: 'origin', traceId: ctx.traceId, payload: {} }],
    });
    const report = await h.kernel.drainEvents('t1');
    assert.equal(report.failures?.[0]?.deadLettered, true);

    const stillBroken = await h.kernel.redeliverDeadLetters('t1');
    assert.deepEqual([stillBroken.delivered, stillBroken.failures?.[0]?.attempts], [0, 2]);

    broken = false;
    const fixed = await h.kernel.redeliverDeadLetters('t1', { consumerId: 'kit:flaky' });
    assert.equal(fixed.delivered, 1);
    assert.deepEqual([handled[0]?.actorId, handled[0]?.causationId, handled[0]?.eventDepth], ['u1', res.events[0]!.id, 1]);
    assert.deepEqual(await h.kernel.listDeliveryFailures('t1'), []);
    assert.equal((await h.kernel.redeliverDeadLetters('t1')).delivered, 0);
    await h.stop();
  });

  it('follows kit.json events.delivery: a "latest" kit installed later skips history', async () => {
    const clock = new FakeClock();
    const ids = new SeqIdGenerator();
    const store = createMemoryStore({ clock, ids });
    let origin!: RuntimeHandles;

    const before = await boot([originKit((x) => (origin = x))], { store, clock, ids });
    const early = before.kernel.createContext({ tenantId: 't1' });
    await origin.storeFor(early).commit({
      events: [{ type: 'job.requested', source: 'origin', traceId: early.traceId, payload: { name: 'history' } }],
    });
    await before.stop();

    const sunk: string[] = [];
    const after = await boot([originKit((x) => (origin = x)), sinkKit(sunk, { startAt: 'latest' })], { store, clock, ids });
    const ctx = after.kernel.createContext({ tenantId: 't1' });
    await origin.storeFor(ctx).commit({
      events: [{ type: 'job.requested', source: 'origin', traceId: ctx.traceId, payload: { name: 'new' } }],
    });
    await after.kernel.drainEvents('t1');
    assert.deepEqual(sunk, ['job.requested:new']);
    await after.stop();
  });

  it('delivers automatically after each commit: settleEvents waits, failures go to onDeliveryIssue', async () => {
    let origin!: RuntimeHandles;
    let loop!: RuntimeHandles;
    const relayed: RuntimeContext[] = [];
    const sunk: string[] = [];
    const issues: DeliveryIssue[] = [];
    const h = await boot([originKit((x) => (origin = x)), relayKit(relayed), sinkKit(sunk), loopKit((x) => (loop = x))], {
      eventDelivery: 'auto',
      maxEventDepth: 2,
      onDeliveryIssue: (issue) => issues.push(issue),
    });
    const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });

    for (const name of ['a', 'b']) {
      await origin.storeFor(ctx).commit({
        events: [{ type: 'job.requested', source: 'origin', traceId: ctx.traceId, payload: { name } }],
      });
    }
    await h.kernel.settleEvents();
    assert.deepEqual(sunk.sort(), ['job.relayed:', 'job.relayed:', 'job.requested:a', 'job.requested:b']);
    assert.equal(relayed.length, 2);
    assert.equal(issues.length, 0);
    // Nothing left for a manual drain
    assert.equal((await h.kernel.drainEvents('t1')).delivered, 0);

    // A loop ends at the depth limit; the automatic delivery reports it
    await startLoop(loop, ctx);
    await h.kernel.settleEvents();
    assert.equal((await h.kernel.readEvents('t1', { types: ['ping.loop'] })).length, 3);
    assert.equal(issues.length, 1);
    assert.equal(issues[0]?.tenantId, 't1');
    assert.equal(issues[0]?.report?.failures?.[0]?.deadLettered, true);
    assert.equal(issues[0]?.retryInMs, undefined, 'a dead-lettered event holds nothing: no retry');
    await h.stop();
  });

  it('watchEvents names the tenant of each commit with events, and a throwing listener changes nothing', async () => {
    let origin!: RuntimeHandles;
    const h = await boot([originKit((x) => (origin = x))]);
    const changed: string[] = [];
    h.kernel.watchEvents(() => {
      throw new Error('listener bug');
    });
    const unwatch = h.kernel.watchEvents((tenantId) => changed.push(tenantId));
    for (const tenantId of ['t1', 't2']) {
      const ctx = h.kernel.createContext({ tenantId, actorId: 'u1' });
      await origin.storeFor(ctx).commit({ events: [{ type: 'job.requested', source: 'origin', traceId: ctx.traceId, payload: {} }] });
    }
    await origin.storeFor(h.kernel.createContext({ tenantId: 't3', actorId: 'u1' })).commit({ writes: [] });
    unwatch();
    const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
    await origin.storeFor(ctx).commit({ events: [{ type: 'job.requested', source: 'origin', traceId: ctx.traceId, payload: {} }] });
    assert.deepEqual(changed, ['t1', 't2'], 'a commit without events tells nobody; an unwatched listener hears nothing more');
    await h.stop();
  });

  /** Listens to `job.requested` and fails the first `failures` deliveries. */
  function flakyKit(failures: number, delivery: KitManifest['events']['delivery'], calls: { n: number; ok?: () => void }): KitDefinition {
    return {
      manifest: manifest({ id: 'flaky', events: { publishes: [], listens: ['job.requested'], delivery } }),
      create() {
        return {
          events: {
            'job.requested': async () => {
              calls.n++;
              if (calls.n <= failures) throw new Error('exporter down');
              calls.ok?.();
            },
          },
        };
      },
    };
  }

  it('retries a consumer held on a failed event with backoff, without waiting for another commit', { timeout: 5_000 }, async () => {
    let origin!: RuntimeHandles;
    const calls: { n: number; ok?: () => void } = { n: 0 };
    const succeeded = new Promise<void>((resolve) => (calls.ok = resolve));
    const issues: DeliveryIssue[] = [];
    const h = await boot([originKit((x) => (origin = x)), flakyKit(2, { onFailure: 'dead-letter', maxAttempts: 5 }, calls)], {
      eventDelivery: 'auto',
      deliveryRetry: { baseMs: 1, maxMs: 4 },
      onDeliveryIssue: (issue) => issues.push(issue),
    });
    const ctx = h.kernel.createContext({ tenantId: 't1' });
    await origin.storeFor(ctx).commit({
      events: [{ type: 'job.requested', source: 'origin', traceId: ctx.traceId, payload: {} }],
    });

    // No further commit: the retries alone get the event through, once the exporter is back. Retry
    // timers never hold a process open, so the test keeps the event loop alive while it waits.
    const keepAlive = setInterval(() => undefined, 1_000);
    await succeeded;
    clearInterval(keepAlive);
    await h.kernel.settleEvents();
    assert.equal(calls.n, 3);
    assert.deepEqual(issues.map((i) => i.retryInMs), [1, 2], 'each retry waits twice as long');
    assert.deepEqual(await h.kernel.listDeliveryFailures('t1'), [], 'the retried failure clears once delivered');
    await h.stop();
  });

  it('stop() drops a pending delivery retry; the held event waits in the log for the next start', { timeout: 5_000 }, async () => {
    let origin!: RuntimeHandles;
    const calls = { n: 0 };
    const issues: DeliveryIssue[] = [];
    const h = await boot([originKit((x) => (origin = x)), flakyKit(Infinity, { onFailure: 'block' }, calls)], {
      eventDelivery: 'auto',
      deliveryRetry: { baseMs: 60_000 },
      onDeliveryIssue: (issue) => issues.push(issue),
    });
    const ctx = h.kernel.createContext({ tenantId: 't1' });
    await origin.storeFor(ctx).commit({
      events: [{ type: 'job.requested', source: 'origin', traceId: ctx.traceId, payload: {} }],
    });
    await h.kernel.settleEvents();
    assert.deepEqual([calls.n, issues.length, issues[0]?.retryInMs], [1, 1, 60_000]);
    assert.deepEqual((await h.kernel.listDeliveryFailures('t1')).map((f) => f.status), ['retrying']);
    await h.stop();
    assert.equal(calls.n, 1);
  });

  it('refuses delivery retry settings that make no sense', async () => {
    await assert.rejects(boot([], { deliveryRetry: { baseMs: -1 } }), /deliveryRetry.baseMs/);
    await assert.rejects(boot([], { deliveryRetry: { baseMs: 10, maxMs: 5 } }), /deliveryRetry.maxMs/);
  });

  it('starts bus.watch() automatically in eventDelivery: "auto", forwards watch issues, and stops it on kernel.stop()', async () => {
    let watchStarts = 0;
    let watchStops = 0;
    let capturedWatchOpts: BusWatchOptions | undefined;

    const makeWatchBusDriver = (): DriverDefinition => ({
      manifest: inprocBusDriver.manifest,
      contract: inprocBusDriver.contract,
      async create(config, env) {
        const inner = (await inprocBusDriver.create(config, env)) as BusSlot;
        const wrapped: BusSlot = {
          subscribe: (s) => inner.subscribe(s),
          start: () => inner.start?.() ?? Promise.resolve(),
          replayPending: (t, c) => inner.replayPending(t, c),
          drain: (t) => inner.drain(t),
          redeliver: (t, c, seqs) => inner.redeliver(t, c, seqs),
          close: () => inner.close?.() ?? Promise.resolve(),
          async watch(opts) {
            watchStarts++;
            capturedWatchOpts = opts;
            return async () => {
              watchStops++;
            };
          },
        };
        return wrapped;
      },
    });

    // Manual mode must not start the background watcher.
    const manual = await createBaseplateHarness({
      level: 'review',
      kits: [],
      levelRules: [],
      contracts: { events: EVENTS, points: POINTS },
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', makeWatchBusDriver()],
      ]),
      eventDelivery: 'manual',
    });
    assert.equal(watchStarts, 0);
    await manual.stop();
    assert.equal(watchStops, 0);

    // Auto mode starts bus.watch(), forwards errors/reports to onDeliveryIssue, and stops on stop().
    const issues: DeliveryIssue[] = [];
    const auto = await createBaseplateHarness({
      level: 'review',
      kits: [],
      levelRules: [],
      contracts: { events: EVENTS, points: POINTS },
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', makeWatchBusDriver()],
      ]),
      eventDelivery: 'auto',
      deliveryRetry: { baseMs: 60_000 },
      onDeliveryIssue: (issue) => issues.push(issue),
    });
    assert.equal(watchStarts, 1);
    assert.ok(capturedWatchOpts);

    capturedWatchOpts.onReport?.('t-remote', {
      delivered: 0,
      failed: 1,
      failures: [{ tenantId: 't-remote', consumerId: 'kit:x', eventType: 'job.requested', eventSeq: 1, attempts: 1, deadLettered: false, message: 'boom' }],
    });
    capturedWatchOpts.onError?.(new Error('pg disconnect'), 't-err');
    assert.equal(issues.length, 2);
    const changed: string[] = [];
    const unwatch = auto.kernel.watchEvents((tenantId) => changed.push(tenantId));
    capturedWatchOpts.onTenantChanged?.('t-peer');
    unwatch();
    capturedWatchOpts.onTenantChanged?.('t-after');
    assert.deepEqual(changed, ['t-peer'], 'a peer commit the bus heard of reaches watchEvents listeners');
    assert.equal(issues[0]?.tenantId, 't-remote');
    assert.equal(issues[0]?.report?.failed, 1);
    assert.equal(issues[1]?.tenantId, 't-err');

    await auto.stop();
    assert.equal(watchStops, 1);
  });

  it('waits for the dead-letter notice of a watched delivery: settleEvents and stop() see it written', async () => {
    let watchOpts: BusWatchOptions | undefined;
    const watchBus: DriverDefinition = {
      manifest: inprocBusDriver.manifest,
      contract: inprocBusDriver.contract,
      async create(config, env) {
        const inner = (await inprocBusDriver.create(config, env)) as BusSlot;
        return {
          subscribe: (sub) => inner.subscribe(sub),
          start: () => inner.start?.() ?? Promise.resolve(),
          replayPending: (t, c) => inner.replayPending(t, c),
          drain: (t) => inner.drain(t),
          redeliver: (t, c, seqs) => inner.redeliver(t, c, seqs),
          close: () => inner.close?.() ?? Promise.resolve(),
          async watch(opts) {
            watchOpts = opts;
            return async () => undefined;
          },
        } satisfies BusSlot;
      },
    };
    // A store whose commits of the notice are slow, as a remote database's are.
    const noticesWritten: string[] = [];
    const slowStore: DriverDefinition = {
      manifest: memoryStoreDriver.manifest,
      contract: memoryStoreDriver.contract,
      async create(config, env) {
        const inner = (await memoryStoreDriver.create(config, env)) as StoreSlot;
        return new Proxy(inner, {
          get(target, prop) {
            if (prop !== 'commit') {
              const value: unknown = Reflect.get(target, prop, target);
              return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
            }
            return async (request: Parameters<StoreSlot['commit']>[0]) => {
              const notice = (request.events ?? []).some((e) => e.type === EVENT_BUS_DEAD_LETTERED);
              if (notice) await new Promise((resolve) => setTimeout(resolve, 20));
              const result = await target.commit(request);
              if (notice) noticesWritten.push(request.tenantId);
              return result;
            };
          },
        });
      },
    };
    const h = await createBaseplateHarness({
      level: 'review',
      kits: [],
      levelRules: [],
      contracts: { events: EVENTS, points: POINTS },
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', slowStore],
        ['bus', watchBus],
      ]),
      eventDelivery: 'auto',
    });
    const deadLettered = {
      delivered: 0,
      failed: 1,
      failures: [{ tenantId: 't1', consumerId: 'kit:x', eventType: 'job.requested', eventSeq: 1, attempts: 3, deadLettered: true, message: 'boom' }],
    };
    watchOpts!.onReport?.('t1', deadLettered);
    await h.kernel.settleEvents();
    assert.deepEqual(noticesWritten, ['t1'], 'settleEvents waits for the notice');
    assert.equal((await h.kernel.readEvents('t1', { types: [EVENT_BUS_DEAD_LETTERED] })).length, 1);

    watchOpts!.onReport?.('t2', { ...deadLettered, failures: [{ ...deadLettered.failures[0]!, tenantId: 't2' }] });
    await h.stop();
    assert.deepEqual(noticesWritten, ['t1', 't2'], 'stop() waits for the notice before it closes the store');
  });
});
