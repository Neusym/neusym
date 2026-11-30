import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import inprocBusEngine from '@neusym/engine-bus-inproc';
import memoryStoreEngine from '@neusym/engine-store-memory';
import {
  EMPTY_CONFIG_SCHEMA,
  StoreError,
  type EngineDefinition,
  type KitDefinition,
  type KitManifest,
  type ObserveSettings,
  type RuntimeContext,
  type RuntimeHandles,
  type SpanRecord,
  type SpanSink,
} from '@neusym/sdk';
import { createBaseplateHarness, FakeClock, SeqIdGenerator } from '../src/index.js';

const POINTS = [{ point: 'obs.check', phases: { guard: ['first'] } }];
const EVENTS = [{ type: 'thing.made' }, { type: 'thing.seen' }];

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

/** Runs the test point, publishes `thing.made`, and hands its handles to the test. */
function runnerKit(capture: (h: RuntimeHandles) => void): KitDefinition {
  return {
    manifest: manifest({ id: 'runner', runs: ['obs.check'], events: { publishes: ['thing.made'], listens: [] } }),
    create(handles) {
      capture(handles);
      return {};
    },
  };
}

const voterKit: KitDefinition = {
  manifest: manifest({ id: 'voter', contributes: [{ point: 'obs.check', kind: 'guard', stage: 'look', phase: 'first' }] }),
  create: () => ({ guards: { look: () => ({ decision: 'allow' }) } }),
};

/** Answers `thing.made` with `thing.seen`, keeping the context it was handed. */
function listenerKit(seen: RuntimeContext[]): KitDefinition {
  return {
    manifest: manifest({ id: 'listener', events: { publishes: ['thing.seen'], listens: ['thing.made'] } }),
    create(lh) {
      return {
        events: {
          'thing.made': async (_ev, ctx) => {
            seen.push(ctx);
            await lh.storeFor(ctx).commit({ events: [{ type: 'thing.seen', source: 'listener', traceId: ctx.traceId, payload: {} }] });
          },
        },
      };
    },
  };
}

function collectingSink(): SpanSink & { spans: SpanRecord[] } {
  const spans: SpanRecord[] = [];
  return { spans, recordSpan: (s) => void spans.push(s) };
}

async function boot(options: { observe?: ObserveSettings; sink?: SpanSink; kits?: KitDefinition[] } = {}) {
  let handles!: RuntimeHandles;
  const seen: RuntimeContext[] = [];
  const h = await createBaseplateHarness({
    level: 'review',
    engineDefinitions: new Map<string, EngineDefinition>([
      ['store', memoryStoreEngine],
      ['bus', inprocBusEngine],
    ]),
    clock: new FakeClock(),
    ids: new SeqIdGenerator(),
    kits: options.kits ?? [runnerKit((x) => (handles = x)), voterKit, listenerKit(seen)],
    contracts: { points: POINTS, events: EVENTS },
    levelRules: [],
    ...(options.sink ? { spanSink: options.sink } : {}),
    ...(options.observe ? { observe: options.observe } : {}),
  });
  const made = (ctx: RuntimeContext) =>
    handles.storeFor(ctx).commit({ events: [{ type: 'thing.made', source: 'runner', traceId: ctx.traceId, payload: {} }] });
  return { h, handles: () => handles, seen, made };
}

const isCode = (code: string) => (err: unknown) => err instanceof StoreError && err.code === code;

describe('Observation settings: capture ceilings, sessions and span detail', () => {
  it('issues each context at the lowest of the workspace, tenant and requested capture, and checks session ids', async () => {
    const { h } = await boot({ observe: { capture: 'metadata', tenantCapture: { t2: 'none' } } });
    const k = h.kernel;
    assert.equal(k.createContext({ tenantId: 't1' }).capture, 'metadata');
    assert.equal(k.createContext({ tenantId: 't1', capture: 'content' }).capture, 'metadata', 'a request cannot raise the ceiling');
    assert.equal(k.createContext({ tenantId: 't1', capture: 'none' }).capture, 'none');
    const t2 = k.createContext({ tenantId: 't2', sessionId: 'ses-1' });
    assert.deepEqual([t2.capture, t2.sessionId], ['none', undefined], 'nothing captured: no session either');
    assert.equal(k.createContext({ tenantId: 't1', sessionId: 'ses-1' }).sessionId, 'ses-1');
    assert.throws(() => k.createContext({ tenantId: 't1', sessionId: 'not a session id!' }), /sessionId must match/);
    assert.throws(() => k.createContext({ tenantId: 't1', capture: 'everything' as never }), /capture must be one of/);
    await h.stop();

    await assert.rejects(boot({ observe: { spans: 'some' as never } }), /observe\.spans must be one of/);
    await assert.rejects(boot({ observe: { tenantCapture: { t1: 'all' as never } } }), /observe\.tenantCapture\["t1"\]/);
  });

  it('lets a copy lower its capture, never raise it', async () => {
    const { h, handles, made } = await boot();
    const ctx = h.kernel.createContext({ tenantId: 't1', capture: 'metadata' });
    assert.throws(() => handles().storeFor({ ...ctx, capture: 'content' }), isCode('CONTEXT_CAPTURE_WIDENED'));
    // An absent capture reads as `content`, so dropping the field raises it too.
    assert.throws(() => handles().storeFor({ ...ctx, capture: undefined }), isCode('CONTEXT_CAPTURE_WIDENED'));
    await assert.rejects(handles().withSpan({ ...ctx, capture: 'content' }, 'w', async () => 1), isCode('CONTEXT_CAPTURE_WIDENED'));
    await assert.rejects(handles().runGuards('obs.check', { ...ctx, capture: 'content' }, {}), isCode('CONTEXT_CAPTURE_WIDENED'));
    await made({ ...ctx, capture: 'none' });
    const [ev] = await h.store.readEvents({ tenantId: 't1' });
    assert.equal(ev?.capture, 'none');
    await h.stop();
  });

  it('stamps session and capture on events, continues them into every listener, and reads the log back by session', async () => {
    const { h, seen, made } = await boot();
    await made(h.kernel.createContext({ tenantId: 't1', sessionId: 'ses-1', capture: 'metadata' }));
    await made(h.kernel.createContext({ tenantId: 't1', sessionId: 'ses-2' }));
    await h.kernel.drainEvents('t1');

    const pick = (type: string, sessionId: string) =>
      h.store.readEvents({ tenantId: 't1', sessionId }).then((evs) => evs.filter((e) => e.type === type).map((e) => [e.sessionId, e.capture]));
    assert.deepEqual(await pick('thing.made', 'ses-1'), [['ses-1', 'metadata']]);
    assert.deepEqual(await pick('thing.seen', 'ses-1'), [['ses-1', 'metadata']], "a listener's events stay in the session at its capture");
    assert.deepEqual(await pick('thing.made', 'ses-2'), [['ses-2', undefined]], 'content is the default and is not stamped');
    assert.deepEqual(seen.map((c) => [c.sessionId, c.capture]), [['ses-1', 'metadata'], ['ses-2', 'content']]);
    assert.deepEqual((await h.kernel.readEvents('t1', { sessionId: 'ses-1' })).map((e) => e.type), ['thing.made', 'thing.seen']);
    await h.stop();
  });

  it('leaves the session out when sessions are off, or when the work captures nothing', async () => {
    const off = await boot({ observe: { sessions: false } });
    const ctx = off.h.kernel.createContext({ tenantId: 't1', sessionId: 'ses-1' });
    assert.equal(ctx.sessionId, undefined);
    await off.made({ ...ctx, sessionId: 'ses-set-by-a-kit' });
    assert.equal((await off.h.store.readEvents({ tenantId: 't1' }))[0]?.sessionId, undefined);
    await off.h.stop();

    const on = await boot();
    const none = on.h.kernel.createContext({ tenantId: 't1', sessionId: 'ses-1', capture: 'none' });
    await on.made({ ...none, sessionId: 'ses-1' });
    assert.deepEqual((await on.h.store.readEvents({ tenantId: 't1' })).map((e) => [e.sessionId, e.capture]), [[undefined, 'none']]);
    await on.h.stop();
  });

  it('records spans by span detail: every stage and delivery, only points and kit spans, or none', async () => {
    const work = async (observe?: ObserveSettings, ctxInput: Record<string, unknown> = {}) => {
      const sink = collectingSink();
      const { h, handles, made } = await boot({ sink, ...(observe ? { observe } : {}) });
      await handles().withSpan(h.kernel.createContext({ tenantId: 't1', sessionId: 'ses-1', ...ctxInput }), 'work', async (span) => {
        await handles().runGuards('obs.check', span.ctx, {});
        await made(span.ctx);
      });
      await h.kernel.drainEvents('t1');
      await h.stop();
      return sink.spans;
    };

    const stages = await work();
    const workSpan = stages.find((s) => s.name === 'work')!;
    assert.ok(stages.some((s) => s.name === 'voter:look'), 'each guard stage has its span');
    const delivery = stages.find((s) => s.name === 'event thing.made')!;
    assert.deepEqual([delivery.kitId, delivery.parentSpanId, delivery.attributes?.kind], ['listener', workSpan.spanId, 'delivery']);
    assert.ok(stages.every((s) => s.sessionId === 'ses-1'), 'every span names its session');

    const points = await work({ spans: 'points' });
    assert.deepEqual(points.map((s) => s.name).sort(), ['guard obs.check', 'work']);
    const ids = new Set(points.map((s) => s.spanId));
    assert.ok(points.every((s) => s.parentSpanId === undefined || ids.has(s.parentSpanId)), 'no span points at a span never recorded');

    assert.deepEqual(await work({ spans: 'off' }), []);
    assert.deepEqual(await work(undefined, { capture: 'none' }), [], 'work that captures nothing records no spans');
    assert.ok((await work({ sessions: false })).every((s) => s.sessionId === undefined));
  });
});
