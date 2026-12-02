import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryStoreDriver, { createMemoryStore } from '@neusym/driver-store-memory';
import { bootKernel, Kernel, type BoundDriverEntry, type KernelBootOptions } from '@neusym/kernel';
import {
  EMPTY_CONFIG_SCHEMA,
  EVENT_GUARD_REFUSED,
  KERNEL_EVENT_SOURCE,
  type ContextItem,
  type DriverDefinition,
  type KitDefinition,
  type KitManifest,
  type RuntimeContext,
  type RuntimeHandles,
  type SpanRecord,
  type SpanSink,
} from '@neusym/sdk';
import { createBaseplateHarness, FakeClock, SeqIdGenerator } from '../src/index.js';

const TRACE_POINTS = [
  { point: 'trace.check', phases: { guard: ['first', 'second'] } },
  { point: 'trace.wrap', phases: { intercept: ['outer', 'inner'] } },
  { point: 'trace.build', phases: { collect: ['gather'], filter: ['trim'] } },
  { point: 'trace.outer', phases: { guard: ['only'] } },
  { point: 'trace.inner', phases: { guard: ['only'] } },
];
const TRACE_EVENTS = [{ type: 'thing.made' }, { type: 'thing.seen' }];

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

/** A kit that runs the test points and hands its handles to the test. */
function runnerKit(capture: (h: RuntimeHandles) => void): KitDefinition {
  return {
    manifest: manifest({
      id: 'runner',
      runs: ['trace.check', 'trace.wrap', 'trace.build', 'trace.outer'],
      events: { publishes: ['thing.made'], listens: [] },
    }),
    create(handles) {
      capture(handles);
      return {};
    },
  };
}

const voterKit: KitDefinition = {
  manifest: manifest({
    id: 'voter',
    contributes: [
      { point: 'trace.check', kind: 'guard', stage: 'look', phase: 'first' },
      { point: 'trace.check', kind: 'guard', stage: 'refuse', phase: 'second' },
      { point: 'trace.wrap', kind: 'intercept', stage: 'wrap', phase: 'outer' },
      { point: 'trace.build', kind: 'collect', stage: 'gather', phase: 'gather' },
      { point: 'trace.build', kind: 'filter', stage: 'trim', phase: 'trim' },
    ],
  }),
  create() {
    return {
      guards: {
        look: () => ({ decision: 'abstain' }),
        refuse: () => ({ decision: 'deny', code: 'NOPE', reason: 'contains private words' }),
      },
      intercepts: {
        wrap: (ctx, input, next) => next(ctx, input),
      },
      collectors: {
        gather: (ctx): ContextItem[] => [
          { id: 'a', source: 'src:a', tenantId: ctx.tenantId, kind: 'doc', content: 'keep me' },
          { id: 'b', source: 'src:b', tenantId: ctx.tenantId, kind: 'doc', content: 'drop me' },
        ],
      },
      filters: {
        trim: (_ctx, _input, items) =>
          items.filter((i) => i.id !== 'b').map((i) => ({ ...i, tainted: true })),
      },
    };
  },
};

async function boot(kits: readonly KitDefinition[], spanSink?: SpanSink | false) {
  return createBaseplateHarness({
    level: 'review',
    driverDefinitions: new Map<string, DriverDefinition>([
      ['store', memoryStoreDriver],
      ['bus', inprocBusDriver],
    ]),
    clock: new FakeClock(),
    ids: new SeqIdGenerator(),
    kits,
    contracts: { points: TRACE_POINTS, events: TRACE_EVENTS },
    levelRules: [],
    ...(spanSink !== undefined ? { spanSink } : {}),
  });
}

function collectingSink(): SpanSink & { spans: SpanRecord[] } {
  const spans: SpanRecord[] = [];
  return { spans, recordSpan: (s) => void spans.push(s) };
}

describe('Kernel tracing: spans around every extension point, stage and kit unit of work', () => {
  it('nests guard, intercept and context spans (with each stage) under the kit span that ran them', async () => {
    let handles!: RuntimeHandles;
    const sink = collectingSink();
    const h = await boot([runnerKit((x) => (handles = x)), voterKit], sink);
    const ctx = h.kernel.createContext({ tenantId: 't1', runId: 'run-1', taskId: 'task-1' });

    await handles.withSpan(ctx, 'work', async (span) => {
      const tally = await handles.runGuards('trace.check', span.ctx, {});
      assert.equal(tally.decision, 'deny');
      assert.equal(tally.decidedBy, 'voter:refuse');
      assert.equal(await handles.runIntercepts('trace.wrap', span.ctx, 1, async (_c, n: number) => n + 1), 2);
      const items = await handles.runContextPipeline('trace.build', span.ctx, {});
      assert.equal(items.length, 1);
    });

    const byName = (name: string) => sink.spans.find((s) => s.name === name)!;
    const root = byName('work');
    assert.equal(root.kitId, 'runner');
    assert.equal(root.runId, 'run-1');
    assert.equal(root.taskId, 'task-1');
    assert.equal(root.parentSpanId, undefined);

    const guard = byName('guard trace.check');
    assert.equal(guard.parentSpanId, root.spanId);
    // A deny is a decision, not an error: the span is ok and says who decided.
    assert.equal(guard.status, 'ok');
    assert.deepEqual(
      { decision: guard.attributes?.decision, code: guard.attributes?.code, decidedBy: guard.attributes?.decidedBy },
      { decision: 'deny', code: 'NOPE', decidedBy: 'voter:refuse' }
    );
    assert.ok(!JSON.stringify(sink.spans).includes('private words'), 'guard reasons stay out of spans');
    const stages = sink.spans.filter((s) => s.parentSpanId === guard.spanId);
    assert.deepEqual(
      stages.map((s) => [s.name, s.kitId, s.attributes?.decision]),
      [
        ['voter:look', 'voter', 'abstain'],
        ['voter:refuse', 'voter', 'deny'],
      ]
    );

    const intercept = byName('intercept trace.wrap');
    assert.equal(intercept.parentSpanId, root.spanId);
    assert.equal(byName('voter:wrap').parentSpanId, intercept.spanId);

    const context = byName('context trace.build');
    assert.equal(context.parentSpanId, root.spanId);
    assert.deepEqual(
      [context.attributes?.collected, context.attributes?.itemsOut, context.attributes?.dropped, context.attributes?.tainted],
      [2, 1, 1, 1]
    );
    const trim = byName('voter:trim');
    assert.equal(trim.parentSpanId, context.spanId);
    assert.deepEqual(trim.attributes?.droppedSources, ['doc:src:b']);
    assert.equal(trim.attributes?.newlyTainted, 1);
    assert.ok(!JSON.stringify(sink.spans).includes('drop me'), 'item content stays out of spans');
    await h.stop();
  });

  it('stamps run, task, span and mode on events from the committing context; a kit cannot set them', async () => {
    let handles!: RuntimeHandles;
    const seen: RuntimeContext[] = [];
    const listener: KitDefinition = {
      manifest: manifest({ id: 'listener', events: { publishes: ['thing.seen'], listens: ['thing.made'] } }),
      create(lh) {
        return {
          events: {
            'thing.made': async (_ev, ctx) => {
              seen.push(ctx);
              await lh.storeFor(ctx).commit({
                events: [{ type: 'thing.seen', source: 'listener', traceId: ctx.traceId, payload: {} }],
              });
            },
          },
        };
      },
    };
    const h = await boot([runnerKit((x) => (handles = x)), voterKit, listener]);
    const base = h.kernel.createContext({ tenantId: 't1' });
    const shadowRun: RuntimeContext = { ...base, runId: 'run-9', taskId: 'task-9', mode: 'shadow' };

    let spanId = '';
    await handles.withSpan(shadowRun, 'emit', async (span) => {
      spanId = span.spanId;
      await handles.storeFor(span.ctx).commit({
        events: [
          // A kit-supplied run context is replaced by the context's own.
          { type: 'thing.made', source: 'runner', traceId: span.ctx.traceId, runId: 'forged', payload: {} },
        ],
      });
    });
    await h.kernel.drainEvents('t1');

    const events = await h.store.readEvents({ tenantId: 't1' });
    const made = events.find((e) => e.type === 'thing.made')!;
    assert.deepEqual(
      { runId: made.runId, taskId: made.taskId, spanId: made.spanId, mode: made.mode },
      { runId: 'run-9', taskId: 'task-9', spanId, mode: 'shadow' }
    );
    // Delivery continues the event's run context, so a handler's own events stay linked to the run.
    assert.equal(seen[0]?.runId, 'run-9');
    assert.equal(seen[0]?.mode, 'shadow');
    // The handler runs in its own delivery span, under the span that committed the event, and its
    // events name that delivery span.
    assert.equal(seen[0]?.parentSpanId, spanId);
    const followUp = events.find((e) => e.type === 'thing.seen')!;
    assert.deepEqual([followUp.runId, followUp.taskId, followUp.spanId], ['run-9', 'task-9', seen[0]?.spanId]);
    await h.stop();
  });

  it('marks failed work as an error span, and a failing span sink never fails the work', async () => {
    let handles!: RuntimeHandles;
    const sink = collectingSink();
    const h = await boot([runnerKit((x) => (handles = x)), voterKit], sink);
    const ctx = h.kernel.createContext({ tenantId: 't1' });

    await assert.rejects(
      handles.withSpan(ctx, 'throws', async () => {
        throw Object.assign(new Error('boom'), { code: 'BOOM' });
      }),
      /boom/
    );
    await handles.withSpan(ctx, 'refused', async (span) => span.setError('REFUSED'));
    const throws = sink.spans.find((s) => s.name === 'throws')!;
    const refused = sink.spans.find((s) => s.name === 'refused')!;
    assert.deepEqual([throws.status, throws.attributes?.['error.code']], ['error', 'BOOM']);
    assert.deepEqual([refused.status, refused.attributes?.['error.code']], ['error', 'REFUSED']);
    await h.stop();

    let handles2!: RuntimeHandles;
    const broken = await boot([runnerKit((x) => (handles2 = x)), voterKit], {
      recordSpan: () => {
        throw new Error('sink down');
      },
    });
    const ctx2 = broken.kernel.createContext({ tenantId: 't1' });
    assert.equal(await handles2.withSpan(ctx2, 'still-works', async () => 42), 42);
    assert.equal((await handles2.runGuards('trace.check', ctx2, {})).decision, 'deny');
    assert.ok(broken.kernel.droppedSpans > 0);
    await broken.stop();
  });

  it('drops and counts spans that finish while spanMaxInFlight writes are pending', async () => {
    const clock = new FakeClock();
    const ids = new SeqIdGenerator();
    const store = createMemoryStore({ clock, ids });
    const bus = await inprocBusDriver.create(
      { clock, ids, secrets: {}, requireDriver: () => store as never, getDriver: () => store as never },
      {}
    );
    const settle: (() => void)[] = [];
    const recorded: string[] = [];
    let handles!: RuntimeHandles;
    const options: KernelBootOptions = {
      level: 'review',
      profile: { id: 'test', version: '0.1.0', description: 'tracing', bindings: {} },
      kits: [runnerKit((x) => (handles = x))],
      drivers: new Map<string, BoundDriverEntry>([
        ['store', { manifest: memoryStoreDriver.manifest, instance: store }],
        ['bus', { manifest: inprocBusDriver.manifest, instance: bus }],
      ]),
      clock,
      ids,
      contracts: { points: TRACE_POINTS, events: TRACE_EVENTS },
      levelRules: [],
      spanSink: {
        recordSpan: (s) => {
          recorded.push(s.name);
          return new Promise<void>((resolve) => settle.push(resolve));
        },
      },
      spanMaxInFlight: 1,
    };
    assert.throws(() => new Kernel({ ...options, spanMaxInFlight: 0 }), /spanMaxInFlight/);
    const kernel = await bootKernel(options);
    const ctx = kernel.createContext({ tenantId: 't1' });
    assert.equal(await handles.withSpan(ctx, 'first', async () => 1), 1);
    assert.equal(await handles.withSpan(ctx, 'second', async () => 2), 2, 'the work is unaffected');
    assert.deepEqual(recorded, ['first']);
    assert.equal(kernel.droppedSpans, 1);
    settle.forEach((resolve) => resolve());
    await kernel.stop();
  });

  it('assigns span ids even with span recording off, so events still name their span', async () => {
    let handles!: RuntimeHandles;
    const h = await boot([runnerKit((x) => (handles = x)), voterKit], false);
    const ctx = h.kernel.createContext({ tenantId: 't1' });
    await handles.withSpan(ctx, 'quiet', async (span) => {
      assert.ok(span.ctx.spanId);
      await handles.storeFor(span.ctx).commit({
        events: [{ type: 'thing.made', source: 'runner', traceId: span.ctx.traceId, payload: {} }],
      });
    });
    const [ev] = await h.store.readEvents({ tenantId: 't1' });
    assert.ok(ev?.spanId);
    assert.equal(ev?.mode, 'live');
    await h.stop();
  });

  it("puts every refused guard run on the log as the kernel's guard.refused, which no kit can publish", async () => {
    let handles!: RuntimeHandles;
    let nesterHandles!: RuntimeHandles;
    /** Runs another guard point inside its own Phase 1; that inner refusal must not be written. */
    const nester: KitDefinition = {
      manifest: manifest({
        id: 'nester',
        runs: ['trace.inner'],
        contributes: [
          { point: 'trace.outer', kind: 'guard', stage: 'peek', phase: 'only' },
          { point: 'trace.inner', kind: 'guard', stage: 'block', phase: 'only' },
        ],
      }),
      create(nh) {
        nesterHandles = nh;
        return {
          guards: {
            peek: async ({ ctx }) => {
              const inner = await nesterHandles.runGuards('trace.inner', ctx, {});
              return { decision: inner.decision === 'deny' ? 'abstain' : 'deny' };
            },
            block: () => ({ decision: 'deny', code: 'INNER' }),
          },
        };
      },
    };
    const sink = collectingSink();
    const h = await boot([runnerKit((x) => (handles = x)), voterKit, nester], sink);
    const ctx = h.kernel.createContext({ tenantId: 't1', runId: 'run-1', taskId: 'task-1' });

    await handles.withSpan(ctx, 'work', async (span) => {
      assert.equal((await handles.runGuards('trace.check', span.ctx, {})).decision, 'deny');
      // A point with no guards allows; an allow is in the span tree only.
      assert.equal((await handles.runGuards('trace.wrap', span.ctx, {})).decision, 'allow');
      assert.equal((await handles.runGuards('trace.outer', span.ctx, {})).decision, 'allow');
    });

    const refused = (await h.store.readEvents({ tenantId: 't1' })).filter((e) => e.type === EVENT_GUARD_REFUSED);
    assert.equal(refused.length, 1);
    const [ev] = refused;
    const guardSpan = sink.spans.find((s) => s.name === 'guard trace.check')!;
    assert.deepEqual(
      { source: ev?.source, runId: ev?.runId, taskId: ev?.taskId, spanId: ev?.spanId, payload: ev?.payload },
      {
        source: KERNEL_EVENT_SOURCE,
        runId: 'run-1',
        taskId: 'task-1',
        spanId: guardSpan.spanId,
        payload: { point: 'trace.check', decision: 'deny', code: 'NOPE', decidedBy: 'voter:refuse' },
      }
    );
    assert.ok(!JSON.stringify(refused).includes('private words'), 'guard reasons stay off the event log');
    assert.equal(guardSpan.attributes?.refusalRecorded, true);
    assert.equal(sink.spans.find((s) => s.name === 'guard trace.inner')?.attributes?.refusalRecorded, false);

    await assert.rejects(
      handles.storeFor(ctx).commit({
        events: [{ type: EVENT_GUARD_REFUSED, source: 'runner', traceId: ctx.traceId, payload: {} }],
      }),
      (err: unknown) => (err as { code?: string }).code === 'EVENT_RESERVED'
    );
    await h.stop();
  });

  it('hands every kit the same frozen description of the deployment: level, kits and drivers by version and capability', async () => {
    let handles!: RuntimeHandles;
    const h = await boot([runnerKit((x) => (handles = x)), voterKit]);
    assert.deepEqual(handles.deployment, {
      level: 'review',
      kits: [
        { id: 'runner', version: '0.1.0' },
        { id: 'voter', version: '0.1.0' },
      ],
      drivers: [
        {
          port: 'bus@1',
          id: inprocBusDriver.manifest.id,
          version: inprocBusDriver.manifest.version,
          capabilities: [...(inprocBusDriver.manifest.capabilities ?? [])].sort(),
        },
        {
          port: 'store@1',
          id: memoryStoreDriver.manifest.id,
          version: memoryStoreDriver.manifest.version,
          capabilities: ['fencing'],
        },
      ],
    });
    assert.equal(h.kernel.deployment, handles.deployment);
    assert.ok(Object.isFrozen(handles.deployment) && Object.isFrozen(handles.deployment.kits[0]));
    await h.stop();
  });
});
