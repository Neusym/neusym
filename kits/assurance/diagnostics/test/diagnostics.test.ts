import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { EVENT_TASK_CHANGED, TASKS_EVENTS } from '@nsym/contract-tasks';
import { EVENT_MODEL_CALLED, EXECUTOR_EVENTS } from '@nsym/contract-executor';
import { EVENT_ACTION_COMPLETED, TOOLS_EVENTS } from '@nsym/contract-tools';
import { EVENT_INTAKE_ACCEPTED, EVENT_INTAKE_REJECTED, INTAKE_EVENTS } from '@nsym/contract-intake';
import { buildDiagnosticsContractCases, DIAGNOSTICS_PORT, type DiagnosticsPort, type DiagnosticsTestEvent, EVENT_FEEDBACK_RECORDED, type FeedbackRecordedPayload } from '@nsym/contract-diagnostics';
import { SECRETS_PORT, type SecretsPort } from '@nsym/contract-secrets';
import inprocBusEngine from '@nsym/engine-bus-inproc';
import memoryStoreEngine, { createMemoryStore } from '@nsym/engine-store-memory';
import {
  EMPTY_CONFIG_SCHEMA,
  KERNEL_EVENT_SOURCE,
  KERNEL_EVENT_TYPES,
  type EngineDefinition,
  type KitDefinition,
  type RuntimeContext,
  type RuntimeHandles,
  type StoreSlot,
} from '@nsym/sdk';
import { bootKitInIsolation, FakeClock, SeqIdGenerator } from '@nsym/testkit';
import diagnosticsKit, { classifyRun } from '../src/index.js';

/** Publishes the run events diagnostics listens to, the way tasks, harness and tool-gateway would. */
function emitterKit(capture: (h: RuntimeHandles) => void): KitDefinition {
  return {
    manifest: {
      id: 'emitter',
      version: '0.1.0',
      needs: { minLevel: 'review' },
      provides: [],
      requires: [],
      optional: [],
      owns: [],
      collections: [],
      runs: [],
      contributes: [],
      events: {
        publishes: [EVENT_TASK_CHANGED, EVENT_MODEL_CALLED, EVENT_ACTION_COMPLETED, EVENT_INTAKE_ACCEPTED, EVENT_INTAKE_REJECTED],
        listens: [],
      },
      configSchema: EMPTY_CONFIG_SCHEMA,
    },
    contracts: {
      events: [...TASKS_EVENTS, ...EXECUTOR_EVENTS, ...TOOLS_EVENTS, ...INTAKE_EVENTS],
    },
    create(handles) {
      capture(handles);
      return {};
    },
  };
}

async function bootDiagnostics(options: { store?: StoreSlot; stubPorts?: Record<string, unknown> } = {}) {
  let emitter!: RuntimeHandles;
  const storeDef: EngineDefinition = options.store
    ? { manifest: memoryStoreEngine.manifest, contract: memoryStoreEngine.contract, create: () => options.store! }
    : memoryStoreEngine;
  const h = await bootKitInIsolation(diagnosticsKit, {
    engineDefinitions: new Map<string, EngineDefinition>([
      ['store', storeDef],
      ['bus', inprocBusEngine],
    ]),
    extraKits: [emitterKit((x) => (emitter = x))],
    ...(options.stubPorts ? { stubPorts: options.stubPorts } : {}),
  });
  const publish = async (ctx: RuntimeContext, events: readonly DiagnosticsTestEvent[]): Promise<void> => {
    for (const ev of events) {
      if (KERNEL_EVENT_TYPES.has(ev.type)) {
        // No kit may publish a kernel event: commit it as the kernel does, with the context's run.
        await h.store.commit({
          tenantId: ctx.tenantId,
          events: [
            {
              type: ev.type,
              source: KERNEL_EVENT_SOURCE,
              traceId: ctx.traceId,
              payload: ev.payload,
              ...(ctx.runId !== undefined ? { runId: ctx.runId } : {}),
              ...(ctx.taskId !== undefined ? { taskId: ctx.taskId } : {}),
              mode: ctx.mode,
              ...(ctx.sessionId !== undefined && ctx.capture !== 'none' ? { sessionId: ctx.sessionId } : {}),
              ...(ctx.capture !== undefined && ctx.capture !== 'content' ? { capture: ctx.capture } : {}),
            },
          ],
        });
        continue;
      }
      await emitter.storeFor(ctx).commit({
        events: [{ type: ev.type, source: 'emitter', traceId: ctx.traceId, payload: ev.payload }],
      });
    }
    const report = await h.kernel.drainEvents(ctx.tenantId);
    assert.equal(report.failed, 0, JSON.stringify(report.failures));
  };
  return { h, publish, diagnostics: h.kernel.requirePort<DiagnosticsPort>(DIAGNOSTICS_PORT) };
}

describe('@nsym/kit-diagnostics (standalone + diagnostics@1 contract suite)', () => {
  for (const tc of buildDiagnosticsContractCases(async () => {
    const { h, publish, diagnostics } = await bootDiagnostics();
    return {
      diagnostics,
      ctx: h.kernel.createContext({ tenantId: 't1' }),
      otherTenantCtx: h.kernel.createContext({ tenantId: 't2' }),
      publish,
      cleanup: () => h.stop(),
    };
  })) {
    it(`contract: ${tc.name}`, () => tc.run());
  }

  it('maps every halt code the review loop produces to a category', () => {
    const cases: [string, string | undefined, boolean, string][] = [
      ['completed', undefined, false, 'ok'],
      ['running', undefined, false, 'in_progress'],
      ['running', undefined, true, 'model_error'],
      ['halted', 'LOOP_DETECTED', false, 'loop'],
      ['halted', 'MAX_STEPS_EXCEEDED', false, 'max_steps'],
      ['halted', 'BUDGET_STEPS_EXHAUSTED', false, 'budget'],
      ['halted', 'KILL_SWITCH_ACTIVE', false, 'kill_switch'],
      ['halted', 'RELEASE_INCOMPATIBLE', false, 'step_refused'],
      ['blocked_output', 'SECRET_LEAK', false, 'output_blocked'],
      ['failed', 'MODEL_OUTPUT_TRUNCATED', false, 'model_truncated'],
      ['failed', 'EMPTY_MODEL_OUTPUT', false, 'empty_output'],
      ['failed', 'OUTPUT_SCHEMA_INVALID', false, 'output_schema'],
      ['failed', 'EVIDENCE_NOT_OBSERVED', false, 'completion_refused'],
      ['failed', 'SOMETHING_NEW', false, 'other'],
    ];
    for (const [status, haltCode, interrupted, expected] of cases) {
      assert.equal(classifyRun(status, haltCode, interrupted), expected, `${status}/${haltCode}`);
    }
  });

  it('counts an event delivered twice once, and redacts leased secrets out of feedback text', async () => {
    const clock = new FakeClock();
    const ids = new SeqIdGenerator();
    const base = createMemoryStore({ clock, ids });
    // Stops once between the diagnostics handler's commit and the cursor advance that follows it.
    let failOnce = true;
    const store = new Proxy(base, {
      get(target, prop) {
        if (prop === 'advanceCursor') {
          return async (tenantId: string, consumerId: string, seq: number): Promise<void> => {
            if (consumerId === 'kit:diagnostics' && failOnce) {
              failOnce = false;
              throw new Error('stopped before the cursor advanced');
            }
            return target.advanceCursor(tenantId, consumerId, seq);
          };
        }
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as StoreSlot;

    const SECRET = 'sk-feedback-1';
    const fakeSecrets: SecretsPort = {
      async registerRef() {},
      async leaseForTarget() {
        throw new Error('unused');
      },
      redactText: (_ctx, s) => s.split(SECRET).join('[REDACTED]'),
      redactValue: <T>(_ctx: unknown, v: T) => v,
      containsSecret: (_ctx, s) => s.includes(SECRET),
    };
    let emitter!: RuntimeHandles;
    const h = await bootKitInIsolation(diagnosticsKit, {
      engineDefinitions: new Map<string, EngineDefinition>([
        ['store', { manifest: memoryStoreEngine.manifest, contract: memoryStoreEngine.contract, create: () => store }],
        ['bus', inprocBusEngine],
      ]),
      extraKits: [emitterKit((x) => (emitter = x))],
      stubPorts: { [SECRETS_PORT]: fakeSecrets },
      clock,
      ids,
    });
    const diagnostics = h.kernel.requirePort<DiagnosticsPort>(DIAGNOSTICS_PORT);
    const ctx = { ...h.kernel.createContext({ tenantId: 't1' }), runId: 'run-1', taskId: 'task-1' };
    await emitter.storeFor(ctx).commit({
      events: [
        {
          type: EVENT_MODEL_CALLED,
          source: 'emitter',
          traceId: ctx.traceId,
          payload: { modelId: 'm', inputTokens: 10, outputTokens: 5, costUsd: 0.5, status: 'ok' },
        },
      ],
    });

    const first = await h.kernel.drainEvents('t1');
    assert.equal(first.failures?.some((f) => f.consumerId === 'kit:diagnostics'), true);
    await h.kernel.drainEvents('t1');
    const summary = await diagnostics.getRun(ctx, 'run-1');
    assert.deepEqual([summary?.modelCalls, summary?.inputTokens, summary?.costUsd], [1, 10, 0.5]);

    const fb = await diagnostics.recordFeedback(ctx, {
      runId: 'run-1',
      rating: 'down',
      comment: `It pasted ${SECRET} into the answer`,
      correction: `Never show ${SECRET}`,
    });
    assert.equal(fb.comment, 'It pasted [REDACTED] into the answer');
    assert.equal(fb.correction, 'Never show [REDACTED]');
    const recorded = (await base.readEvents({ tenantId: 't1' })).find((e) => e.type === EVENT_FEEDBACK_RECORDED)!;
    assert.equal(recorded.runId, 'run-1');
    assert.deepEqual(recorded.payload as FeedbackRecordedPayload, {
      feedbackId: fb.id,
      runId: 'run-1',
      taskId: 'task-1',
      rating: 'down',
      labels: [],
      hasCorrection: true,
      source: 'person',
    });
    assert.ok(!JSON.stringify(await base.readEvents({ tenantId: 't1' })).includes(SECRET));
    await h.stop();
  });

  it('puts a task change on the run its payload names, never on the run of the work that committed it', async () => {
    const { h, publish, diagnostics } = await bootDiagnostics();
    const ctx = h.kernel.createContext({ tenantId: 't1', sessionId: 'ses-a' });
    const runA = { ...ctx, taskId: 'task-a', runId: 'run-a' };
    const runB = { ...ctx, taskId: 'task-b', runId: 'run-b' };
    const changed = (payload: Record<string, unknown>) => ({ type: EVENT_TASK_CHANGED, payload });
    await publish(runA, [changed({ taskId: 'task-a', runId: 'run-a', status: 'running' })]);
    await publish(runB, [changed({ taskId: 'task-b', runId: 'run-b', status: 'running' })]);
    await publish(runB, [changed({ taskId: 'task-b', runId: 'run-b', status: 'waiting' })]);

    // Run A's spend halts waiting task B, and queued task C that never ran, from run A's context.
    await publish(runA, [
      changed({ taskId: 'task-b', runId: 'run-b', status: 'halted', haltCode: 'BUDGET_EXCEEDED' }),
      changed({ taskId: 'task-c', status: 'halted', haltCode: 'BUDGET_EXCEEDED' }),
    ]);
    const a = await diagnostics.getRun(ctx, 'run-a');
    const b = await diagnostics.getRun(ctx, 'run-b');
    assert.deepEqual([a?.taskId, a?.status, a?.haltCode, a?.category], ['task-a', 'running', undefined, 'in_progress']);
    assert.deepEqual([b?.taskId, b?.status, b?.haltCode, b?.category], ['task-b', 'halted', 'BUDGET_EXCEEDED', 'budget']);

    // A change about another task whose run has no summary yet does not start one from the wrong work.
    await publish(runA, [changed({ taskId: 'task-d', runId: 'run-d', status: 'halted', haltCode: 'BUDGET_EXCEEDED' })]);
    assert.equal(await diagnostics.getRun(ctx, 'run-d'), undefined);
    // ...and does not count task D's run or outcome in the committing work's session either.
    const ses = await diagnostics.getSession(ctx, 'ses-a');
    assert.ok(ses);
    assert.ok(!ses.runIds.includes('run-d'), 'foreign run not counted in this session');
    assert.ok(!ses.taskIds.includes('task-d'), 'foreign task not counted in this session');
    await h.stop();
  });

  it('keeps session counters accurate past 100 ids, counts RETRIES_EXHAUSTED as model_error only after a model failure, splits multi-model cost, and blocks feedback at capture none', async () => {
    const { h, publish, diagnostics } = await bootDiagnostics();
    const base = h.kernel.createContext({ tenantId: 't1', sessionId: 'ses-big' });

    // 105 distinct tasks/traces, each emitting 2 events: counters must be 105, never 105*2
    for (let i = 1; i <= 105; i++) {
      const ctx = { ...base, traceId: `tr-${i}`, taskId: `task-${i}`, runId: `run-${i}` };
      await publish(ctx, [
        { type: EVENT_TASK_CHANGED, payload: { taskId: `task-${i}`, runId: `run-${i}`, status: 'running' } },
        { type: EVENT_TASK_CHANGED, payload: { taskId: `task-${i}`, runId: `run-${i}`, status: 'completed' } },
      ]);
    }
    const ses = await diagnostics.getSession(base, 'ses-big');
    assert.equal(ses?.traces, 105);
    assert.equal(ses?.tasks, 105);
    assert.equal(ses?.runs, 105);
    assert.equal(ses?.taskIds.length, 100);

    // Multi-model run cost is attributed per model instead of double-counted
    const multiCtx = { ...base, traceId: 'tr-multi', taskId: 'task-multi', runId: 'run-multi' };
    await publish(multiCtx, [
      { type: EVENT_MODEL_CALLED, payload: { runId: 'run-multi', taskId: 'task-multi', modelId: 'm-cheap', inputTokens: 10, outputTokens: 10, costUsd: 0.1 } },
      { type: EVENT_MODEL_CALLED, payload: { runId: 'run-multi', taskId: 'task-multi', modelId: 'm-big', inputTokens: 10, outputTokens: 10, costUsd: 0.9 } },
      { type: EVENT_TASK_CHANGED, payload: { taskId: 'task-multi', runId: 'run-multi', status: 'failed', haltCode: 'RETRIES_EXHAUSTED' } },
    ]);
    const multiRun = await diagnostics.getRun(base, 'run-multi');
    // Both model calls succeeded: the run gave up for another reason, so it is not a model error.
    assert.equal(multiRun?.category, 'other');
    assert.equal(classifyRun('failed', 'RETRIES_EXHAUSTED', false, true), 'model_error');
    const byModel = await diagnostics.report(base, 'model');
    assert.equal(byModel.rows.find((r) => r.key === 'm-cheap')?.costUsd, 0.1);
    assert.equal(byModel.rows.find((r) => r.key === 'm-big')?.costUsd, 0.9);

    // review #93: a run that recovered from a transient model error is not a model error when it
    // later gives up for another reason, and a completed run is not grouped under that error.
    const recoveredCtx = { ...base, traceId: 'tr-rec', taskId: 'task-rec', runId: 'run-rec' };
    await publish(recoveredCtx, [
      { type: EVENT_MODEL_CALLED, payload: { runId: 'run-rec', taskId: 'task-rec', modelId: 'm', status: 'error', errorCode: 'MODEL_TIMEOUT' } },
      { type: EVENT_MODEL_CALLED, payload: { runId: 'run-rec', taskId: 'task-rec', modelId: 'm', inputTokens: 5, outputTokens: 5, costUsd: 0 } },
      { type: EVENT_TASK_CHANGED, payload: { taskId: 'task-rec', runId: 'run-rec', status: 'failed', haltCode: 'RETRIES_EXHAUSTED' } },
    ]);
    const recovered = await diagnostics.getRun(base, 'run-rec');
    assert.equal(recovered?.category, 'other');
    assert.equal(recovered?.lastModelError, undefined);
    assert.equal(recovered?.modelErrors, 1);

    // review #94: feedback recorded with a dedupeKey is recorded once, even when two calls race.
    const raced = await Promise.all([
      diagnostics.recordFeedback(base, { runId: 'run-multi', rating: 'down', source: 'scorer', labels: ['implicit'], dedupeKey: 'implicit-session-signal' }),
      diagnostics.recordFeedback(base, { runId: 'run-multi', rating: 'down', source: 'scorer', labels: ['implicit'], dedupeKey: 'implicit-session-signal' }),
    ]);
    assert.equal(raced[0].id, raced[1].id);
    assert.equal(
      (await diagnostics.listFeedback(base, 'run-multi')).filter((f) => f.labels.includes('implicit')).length,
      1
    );

    // Feedback is refused when capture is 'none'
    const noneCtx = h.kernel.createContext({ tenantId: 't1', capture: 'none' });
    await assert.rejects(() => diagnostics.recordFeedback(noneCtx, { runId: 'run-multi', rating: 'down' }), /capture is "none"/);

    // Prototype property names as tool names or outcome codes do not crash aggregation
    const protoCtx = { ...base, traceId: 'tr-proto', taskId: 'task-proto', runId: 'run-proto' };
    await publish(protoCtx, [
      {
        type: EVENT_ACTION_COMPLETED,
        payload: {
          runId: 'run-proto',
          taskId: 'task-proto',
          toolName: 'toString',
          effect: 'read',
          status: 'denied',
          code: 'constructor',
          refusedBy: 'valueOf',
          durationMs: 1,
        },
      },
    ]);
    const protoRun = await diagnostics.getRun(base, 'run-proto');
    assert.equal(protoRun?.tools['toString']?.calls, 1);
    assert.equal(protoRun?.tools['toString']?.outcomes['constructor'], 1);
    await h.stop();
  });

  it('pruneFeedback deletes old feedback records per tenant while keeping run and session summaries intact', async () => {
    const { h, diagnostics, publish } = await bootDiagnostics();
    const t1 = h.kernel.createContext({ tenantId: 't1', sessionId: 'ses-1' });
    const t2 = h.kernel.createContext({ tenantId: 't2', sessionId: 'ses-2' });

    await publish({ ...t1, runId: 'run-1', taskId: 'task-1' }, [
      { type: EVENT_MODEL_CALLED, payload: { runId: 'run-1', taskId: 'task-1', modelId: 'm1', inputTokens: 10, outputTokens: 5, costUsd: 0.01 } },
      { type: EVENT_TASK_CHANGED, payload: { taskId: 'task-1', runId: 'run-1', status: 'completed' } },
    ]);
    await publish({ ...t2, runId: 'run-2', taskId: 'task-2' }, [
      { type: EVENT_MODEL_CALLED, payload: { runId: 'run-2', taskId: 'task-2', modelId: 'm1', inputTokens: 10, outputTokens: 5, costUsd: 0.01 } },
      { type: EVENT_TASK_CHANGED, payload: { taskId: 'task-2', runId: 'run-2', status: 'completed' } },
    ]);

    const oldFb = await diagnostics.recordFeedback(t1, { runId: 'run-1', rating: 'down', comment: 'old comment', correction: 'old fix' });
    await diagnostics.recordFeedback(t2, { runId: 'run-2', rating: 'down', comment: 't2 old comment' });

    h.clock.advance(10 * 24 * 60 * 60 * 1000);
    const recentFb = await diagnostics.recordFeedback(t1, { runId: 'run-1', rating: 'up', comment: 'recent comment' });

    const res = await diagnostics.pruneFeedback!(t1, { olderThanDays: 5 });
    assert.equal(res.removed, 1);
    assert.equal(res.kept, 1);

    // Only the recent feedback record survives for t1; t2 is untouched
    const t1Remaining = await diagnostics.listFeedback(t1, 'run-1');
    assert.deepStrictEqual(
      t1Remaining.map((f) => f.id),
      [recentFb.id]
    );
    assert.notEqual(t1Remaining[0]?.id, oldFb.id);
    assert.equal((await diagnostics.listFeedback(t2, 'run-2')).length, 1);

    // Run and session summaries (including aggregate feedback counts) remain completely intact
    const runSummary = await diagnostics.getRun(t1, 'run-1');
    assert.ok(runSummary);
    assert.deepStrictEqual(runSummary.feedback, { up: 1, down: 1, last: 'up' });
    const sessionSummary = await diagnostics.getSession(t1, 'ses-1');
    assert.ok(sessionSummary);
    assert.deepStrictEqual(sessionSummary.feedback, { up: 1, down: 1 });

    // Invalid cutoff inputs are rejected
    await assert.rejects(() => diagnostics.pruneFeedback!(t1, {}), /requires either/);
    await assert.rejects(() => diagnostics.pruneFeedback!(t1, { olderThanDays: -1 }), /non-negative/);
    await assert.rejects(() => diagnostics.pruneFeedback!(t1, { beforeIso: 'invalid' }), /Invalid beforeIso/);
    await assert.rejects(() => diagnostics.pruneFeedback!(t1, { olderThanDays: 1, beforeIso: t1.nowIso() }), /not both/);
    await h.stop();
  });
});
