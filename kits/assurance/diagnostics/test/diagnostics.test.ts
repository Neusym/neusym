import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { EVENT_TASK_CHANGED, TASKS_EVENTS } from '@neusym/contract-tasks';
import { EVENT_AGENT_TOOL_CALLED, EVENT_MODEL_CALLED, EXECUTOR_EVENTS } from '@neusym/contract-executor';
import { EVENT_ACTION_COMPLETED, TOOLS_EVENTS } from '@neusym/contract-tools';
import { EVENT_INTAKE_ACCEPTED, EVENT_INTAKE_REJECTED, INTAKE_EVENTS } from '@neusym/contract-intake';
import {
  buildDiagnosticsContractCases,
  CODE_DEFECT_NOT_DEFINED,
  DIAGNOSTICS_PORT,
  type DiagnosticsPort,
  type DiagnosticsTestEvent,
  EVENT_FEEDBACK_RECORDED,
  type FeedbackRecordedPayload,
} from '@neusym/contract-diagnostics';
import { SECRETS_PORT, type SecretsPort } from '@neusym/contract-secrets';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryStoreDriver, { createMemoryStore } from '@neusym/driver-store-memory';
import {
  EMPTY_CONFIG_SCHEMA,
  KERNEL_EVENT_SOURCE,
  KERNEL_EVENT_TYPES,
  stableHash,
  type DriverDefinition,
  type KitDefinition,
  type RuntimeContext,
  type RuntimeHandles,
  type StoreSlot,
} from '@neusym/sdk';
import { bootKitInIsolation, FakeClock, SeqIdGenerator } from '@neusym/testkit';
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
        publishes: [EVENT_TASK_CHANGED, EVENT_MODEL_CALLED, EVENT_AGENT_TOOL_CALLED, EVENT_ACTION_COMPLETED, EVENT_INTAKE_ACCEPTED, EVENT_INTAKE_REJECTED],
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
  const storeDef: DriverDefinition = options.store
    ? { manifest: memoryStoreDriver.manifest, contract: memoryStoreDriver.contract, create: () => options.store! }
    : memoryStoreDriver;
  const h = await bootKitInIsolation(diagnosticsKit, {
    driverDefinitions: new Map<string, DriverDefinition>([
      ['store', storeDef],
      ['bus', inprocBusDriver],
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

describe('@neusym/kit-diagnostics (standalone + diagnostics@1 contract suite)', () => {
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
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', { manifest: memoryStoreDriver.manifest, contract: memoryStoreDriver.contract, create: () => store }],
        ['bus', inprocBusDriver],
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

  it("counts an external agent's own tool calls (agent.tool_called) in the run, under the adapter's name", async () => {
    const { h, diagnostics, publish } = await bootDiagnostics();
    const ctx = { ...h.kernel.createContext({ tenantId: 't1' }), traceId: 'tr-cli', taskId: 'task-cli', runId: 'run-cli' };
    const call = (toolName: string, status: 'ok' | 'error', exitCode: number) => ({
      type: EVENT_AGENT_TOOL_CALLED,
      payload: { runId: 'run-cli', taskId: 'task-cli', adapter: 'claude-code', toolName, status, exitCode, step: 0 },
    });
    await publish(ctx, [
      { type: EVENT_MODEL_CALLED, payload: { runId: 'run-cli', taskId: 'task-cli', modelId: 'm', inputTokens: 1, outputTokens: 1, costUsd: 0.01 } },
      call('Edit', 'ok', 0),
      call('Edit', 'ok', 0),
      call('Bash', 'error', 1),
      { type: EVENT_TASK_CHANGED, payload: { taskId: 'task-cli', runId: 'run-cli', status: 'completed' } },
    ]);
    const run = await diagnostics.getRun(h.kernel.createContext({ tenantId: 't1' }), 'run-cli');
    assert.equal(run?.toolCalls, 3);
    assert.equal(run?.toolFailures, 1);
    assert.deepEqual(run?.tools['claude-code:Edit'], { calls: 2, failed: 0, outcomes: {} });
    assert.deepEqual(run?.tools['claude-code:Bash'], { calls: 1, failed: 1, outcomes: { 'exit 1': 1 } });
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

  it('registers defect definitions, tags runs idempotently with capture/redaction/clipping, and reports by defect & release', async () => {
    const secretValue = 'SUPER_SECRET_DEFECT_TOKEN_777';
    const stubSecrets: Partial<SecretsPort> = {
      redactText: (_ctx, text) => text.replaceAll(secretValue, '[REDACTED]'),
    };
    let emitter!: RuntimeHandles;
    const h = await bootKitInIsolation(diagnosticsKit, {
      level: 'review',
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
      ]),
      extraKits: [emitterKit((eh) => { emitter = eh; })],
      stubPorts: { [SECRETS_PORT]: stubSecrets },
    });
    try {
      const diagnostics = h.kernel.requirePort<DiagnosticsPort>(DIAGNOSTICS_PORT);
      const t1 = h.kernel.createContext({ tenantId: 't1', actorId: 'op-1' });
      const t1Meta = h.kernel.createContext({ tenantId: 't1', actorId: 'op-1', capture: 'metadata' });
      const t1None = h.kernel.createContext({ tenantId: 't1', actorId: 'op-1', capture: 'none' });

      const publish = async (ctx: RuntimeContext, events: readonly DiagnosticsTestEvent[]): Promise<void> => {
        await emitter.storeFor(ctx).commit({
          events: events.map((e) => ({
            type: e.type,
            source: 'emitter',
            traceId: ctx.traceId,
            payload: e.payload,
          })),
        });
        await h.kernel.drainEvents(ctx.tenantId);
      };

      // Emit two runs under two different releases (including agentDefId & releaseId on model.called)
      await publish({ ...t1, runId: 'run-r1', taskId: 'task-r1' }, [
        {
          type: EVENT_MODEL_CALLED,
          payload: {
            runId: 'run-r1',
            taskId: 'task-r1',
            modelId: 'm1',
            manifestId: 'man-1',
            agentDefId: 'agent@v1',
            releaseId: 'rel-1',
            inputTokens: 100,
            outputTokens: 20,
            costUsd: 0.05,
            status: 'ok',
          },
        },
        { type: EVENT_TASK_CHANGED, payload: { taskId: 'task-r1', runId: 'run-r1', status: 'completed' } },
      ]);
      await publish({ ...t1, runId: 'run-r2', taskId: 'task-r2' }, [
        {
          type: EVENT_MODEL_CALLED,
          payload: {
            runId: 'run-r2',
            taskId: 'task-r2',
            modelId: 'm1',
            manifestId: 'man-2',
            agentDefId: 'agent@v2',
            releaseId: 'rel-2',
            inputTokens: 100,
            outputTokens: 20,
            costUsd: 0.07,
            status: 'ok',
          },
        },
        { type: EVENT_TASK_CHANGED, payload: { taskId: 'task-r2', runId: 'run-r2', status: 'failed', haltCode: 'E_FAIL' } },
      ]);

      const sum1 = await diagnostics.getRun(t1, 'run-r1');
      assert.equal(sum1?.agentDefId, 'agent@v1');
      assert.equal(sum1?.releaseId, 'rel-1');

      // Register defect definitions
      const defHalluc = await diagnostics.registerDefectDefinition!(t1, {
        id: 'hallucinated-citation',
        title: 'Hallucinated Citation',
        severity: 'high',
        remediationTarget: 'agent_instructions',
      });
      assert.equal(defHalluc.id, 'hallucinated-citation');
      assert.equal(defHalluc.createdBy, 'op-1');
      await diagnostics.registerDefectDefinition!(t1, {
        id: 'missed-check',
        title: 'Missed Verification Check',
        severity: 'medium',
      });
      const defs = await diagnostics.listDefectDefinitions!(t1);
      assert.deepEqual(
        defs.map((d) => d.id),
        ['hallucinated-citation', 'missed-check']
      );

      // Unknown run rejected
      await assert.rejects(
        diagnostics.tagRunDefect!(t1, { runId: 'no-such-run', defectId: 'hallucinated-citation', source: 'verifier' }),
        /No recorded run/
      );

      // Undefined defect rejected with DEFECT_NOT_DEFINED
      await assert.rejects(
        diagnostics.tagRunDefect!(t1, { runId: 'run-r1', defectId: 'not-registered', source: 'verifier' }),
        (err: unknown) => (err as { code?: string }).code === CODE_DEFECT_NOT_DEFINED
      );

      // Capture `none` refused with CAPTURE_NOT_ALLOWED
      await assert.rejects(
        diagnostics.tagRunDefect!(t1None, {
          runId: 'run-r1',
          defectId: 'hallucinated-citation',
          source: 'person',
          summary: 'should not persist',
        }),
        (err: unknown) => (err as { code?: string }).code === 'CAPTURE_NOT_ALLOWED'
      );

      // Capture `metadata` withholds summary text
      const metaTag = await diagnostics.tagRunDefect!(t1Meta, {
        runId: 'run-r1',
        defectId: 'missed-check',
        source: 'validator',
        summary: 'private detail withheld at metadata capture',
        dedupeKey: 'meta-1',
      });
      assert.equal(metaTag.summary, undefined);
      assert.equal(metaTag.agentDefId, 'agent@v1');
      assert.equal(metaTag.releaseId, 'rel-1');

      // Tag a completed run with secret + long summary (> 500 chars) -> redacted and clipped to 500 chars
      const longSummary = `Leaked ${secretValue} ` + 'A'.repeat(600);
      const tagged1 = await diagnostics.tagRunDefect!(t1, {
        runId: 'run-r1',
        defectId: 'hallucinated-citation',
        source: 'verifier',
        summary: longSummary,
        evidenceArtifactId: 'art-1',
        dedupeKey: 'k1',
      });
      assert.ok(tagged1.summary);
      assert.equal(tagged1.summary!.includes(secretValue), false);
      assert.ok(tagged1.summary!.includes('[REDACTED]'));
      assert.equal(tagged1.summary!.length, 500);
      assert.equal(tagged1.releaseId, 'rel-1');
      assert.equal(tagged1.agentDefId, 'agent@v1');

      // Tagging twice with same dedupeKey returns the exact first record
      const taggedDup = await diagnostics.tagRunDefect!(t1, {
        runId: 'run-r1',
        defectId: 'hallucinated-citation',
        source: 'verifier',
        summary: 'different text ignored on dedupe',
        dedupeKey: 'k1',
      });
      assert.equal(taggedDup.id, tagged1.id);
      assert.equal(taggedDup.summary, tagged1.summary);

      // Tag run-r2 under rel-2 as well
      await diagnostics.tagRunDefect!(t1, {
        runId: 'run-r2',
        defectId: 'hallucinated-citation',
        source: 'person',
        summary: 'Bad ref on rel-2',
      });

      // listRunDefects filters by runId and defectId
      assert.equal((await diagnostics.listRunDefects!(t1, { runId: 'run-r1' })).length, 2);
      assert.equal((await diagnostics.listRunDefects!(t1, { defectId: 'hallucinated-citation' })).length, 2);

      // report('defect') across all releases
      const repAll = await diagnostics.report(t1, 'defect');
      assert.equal(repAll.groupBy, 'defect');
      assert.equal(repAll.runs, 2);
      const hallucRow = repAll.rows.find((r) => r.key === 'hallucinated-citation')!;
      assert.equal(hallucRow.total, 2);
      assert.equal(hallucRow.failed, 1);
      assert.deepEqual(hallucRow.codes, { verifier: 1, person: 1 });
      assert.deepEqual(hallucRow.exampleRunIds.sort(), ['run-r1', 'run-r2']);

      // report('defect', { releaseId: 'rel-1' }) filters per release
      const repRel1 = await diagnostics.report(t1, 'defect', { releaseId: 'rel-1' });
      assert.equal(repRel1.runs, 1);
      assert.equal(repRel1.rows.find((r) => r.key === 'hallucinated-citation')?.total, 1);
      assert.equal(repRel1.rows.find((r) => r.key === 'missed-check')?.total, 1);

      const repRel2 = await diagnostics.report(t1, 'defect', { releaseId: 'rel-2' });
      assert.equal(repRel2.runs, 1);
      assert.equal(repRel2.rows.length, 1);
      assert.equal(repRel2.rows[0]?.key, 'hallucinated-citation');
      assert.equal(repRel2.rows[0]?.total, 1);
    } finally {
      await h.stop();
    }
  });

  /** Boots diagnostics on a store and clock the test holds, and records one completed run. */
  async function bootWithRun(options: { secrets?: SecretsPort } = {}) {
    const clock = new FakeClock(1_767_225_600_000);
    const ids = new SeqIdGenerator();
    const store = createMemoryStore({ clock, ids });
    let emitter!: RuntimeHandles;
    const h = await bootKitInIsolation(diagnosticsKit, {
      level: 'review',
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', { manifest: memoryStoreDriver.manifest, contract: memoryStoreDriver.contract, create: () => store }],
        ['bus', inprocBusDriver],
      ]),
      extraKits: [emitterKit((x) => (emitter = x))],
      ...(options.secrets ? { stubPorts: { [SECRETS_PORT]: options.secrets } } : {}),
      clock,
      ids,
    });
    const diagnostics = h.kernel.requirePort<DiagnosticsPort>(DIAGNOSTICS_PORT);
    const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'op-1' });
    const runCtx = { ...ctx, runId: 'run-1', taskId: 'task-1' };
    await emitter.storeFor(runCtx).commit({
      events: [
        {
          type: EVENT_MODEL_CALLED,
          source: 'emitter',
          traceId: runCtx.traceId,
          payload: { runId: 'run-1', taskId: 'task-1', modelId: 'm', costUsd: 0.1, status: 'ok' },
        },
        {
          type: EVENT_TASK_CHANGED,
          source: 'emitter',
          traceId: runCtx.traceId,
          payload: { taskId: 'task-1', runId: 'run-1', status: 'completed' },
        },
      ],
    });
    await h.kernel.drainEvents('t1');
    return { h, store, clock, diagnostics, ctx };
  }

  it('lists and reports defect tags newest first by time (not by id hash), and keeps tags written with the older id format', async () => {
    const { h, store, clock, diagnostics, ctx } = await bootWithRun();
    try {
      await diagnostics.registerDefectDefinition!(ctx, { id: 'd1', title: 'Defect one', severity: 'low' });
      // A tag written before record ids were time-ordered: stored under its hash id.
      const legacyId = `rd_${stableHash(['run-1', 'd1', 'legacy-key'])}`;
      await store.commit({
        tenantId: 't1',
        writes: [
          {
            kind: 'put',
            collection: 'run_defects',
            id: legacyId,
            data: {
              kind: 'run_defect',
              id: legacyId,
              runId: 'run-1',
              defectId: 'd1',
              source: 'person',
              createdAt: ctx.nowIso(),
            },
            expectedVersion: 0,
          },
        ],
      });

      const tagged: string[] = [];
      for (let i = 0; i < 12; i++) {
        clock.advance(1_000);
        const rec = await diagnostics.tagRunDefect!(ctx, { runId: 'run-1', defectId: 'd1', source: 'validator', dedupeKey: `k${i}` });
        tagged.push(rec.id);
      }
      const newestFirst = [...tagged].reverse();

      // The newest five, then the five before them through the cursor, by tag time.
      const page1 = await diagnostics.listRunDefects!(ctx, { limit: 5 });
      assert.deepEqual(page1.map((r) => r.id), newestFirst.slice(0, 5));
      const page2 = await diagnostics.listRunDefects!(ctx, { limit: 5, afterId: page1[4]!.id });
      assert.deepEqual(page2.map((r) => r.id), newestFirst.slice(5, 10));
      assert.deepEqual((await diagnostics.listRunDefects!(ctx, { runId: 'run-1', limit: 3 })).map((r) => r.id), newestFirst.slice(0, 3));
      assert.deepEqual((await diagnostics.listRunDefects!(ctx, { defectId: 'd1', limit: 3 })).map((r) => r.id), newestFirst.slice(0, 3));

      // Tagging again is one tag, for a new tag and for one stored with the older id format alike.
      clock.advance(1_000);
      const again = await diagnostics.tagRunDefect!(ctx, { runId: 'run-1', defectId: 'd1', source: 'validator', dedupeKey: 'k0' });
      assert.equal(again.id, tagged[0]);
      const legacyAgain = await diagnostics.tagRunDefect!(ctx, { runId: 'run-1', defectId: 'd1', source: 'person', dedupeKey: 'legacy-key' });
      assert.equal(legacyAgain.id, legacyId);
      // Every record once, the older one last: it predates every time-ordered id.
      const all = await diagnostics.listRunDefects!(ctx, { limit: 100 });
      assert.deepEqual(all.map((r) => r.id), [...newestFirst, legacyId]);

      const report = await diagnostics.report(ctx, 'defect');
      assert.deepEqual(report.rows.map((r) => [r.key, r.total, r.codes]), [['d1', 1, { validator: 12, person: 1 }]]);
      assert.equal(report.truncated, undefined);
    } finally {
      await h.stop();
    }
  });

  it('counts the newest defect tags up to its scan bound and says when older ones were left out', async () => {
    const { h, store, clock, diagnostics, ctx } = await bootWithRun();
    try {
      // 10 000 old tags of one defect, written straight to the store with older times.
      for (let batch = 0; batch < 10; batch++) {
        const writes = Array.from({ length: 1_000 }, (_, i) => {
          const n = batch * 1_000 + i;
          const id = `rdt_${String(1_000_000 + n).padStart(15, '0')}_${String(n).padStart(14, '0')}`;
          return {
            kind: 'put' as const,
            collection: 'run_defects',
            id,
            data: { kind: 'run_defect', id, runId: 'run-1', defectId: 'd-old', source: 'tool', createdAt: '2020-01-01T00:00:00.000Z' },
            expectedVersion: 0,
          };
        });
        await store.commit({ tenantId: 't1', writes });
      }
      const full = await diagnostics.report(ctx, 'defect');
      assert.equal(full.truncated, undefined, 'exactly the bound is not truncated');
      assert.equal(full.rows.find((r) => r.key === 'd-old')?.codes.tool, 10_000);

      await diagnostics.registerDefectDefinition!(ctx, { id: 'd-new', title: 'New defect', severity: 'high' });
      clock.advance(1_000);
      await diagnostics.tagRunDefect!(ctx, { runId: 'run-1', defectId: 'd-new', source: 'verifier' });
      const report = await diagnostics.report(ctx, 'defect');
      assert.equal(report.truncated, true);
      // The newest tag is counted; the oldest one past the bound is not.
      assert.equal(report.rows.find((r) => r.key === 'd-new')?.total, 1);
      assert.equal(report.rows.find((r) => r.key === 'd-old')?.codes.tool, 9_999);
    } finally {
      await h.stop();
    }
  });

  it('warms a cold secrets cache before it redacts a defect summary or feedback text (a freshly started process)', async () => {
    const SECRET = 'sk-cold-start-42';
    // Like the secrets kit after a restart: it knows no leased value until the tenant is warmed.
    const warmed = new Set<string>();
    const coldSecrets: SecretsPort = {
      async registerRef() {},
      async leaseForTarget() {
        throw new Error('unused');
      },
      async warmTenant(c) {
        warmed.add(c.tenantId);
      },
      redactText: (c, s) => (warmed.has(c.tenantId) ? s.split(SECRET).join('[REDACTED]') : s),
      redactValue: <T>(_c: unknown, v: T) => v,
      containsSecret: (c, s) => warmed.has(c.tenantId) && s.includes(SECRET),
    };
    const { h, store, diagnostics, ctx } = await bootWithRun({ secrets: coldSecrets });
    try {
      await diagnostics.registerDefectDefinition!(ctx, { id: 'leak', title: 'Leaked a key', severity: 'critical' });
      const tag = await diagnostics.tagRunDefect!(ctx, {
        runId: 'run-1',
        defectId: 'leak',
        source: 'verifier',
        summary: `The answer quoted ${SECRET}`,
      });
      assert.equal(tag.summary, 'The answer quoted [REDACTED]');

      warmed.clear();
      const fb = await diagnostics.recordFeedback(ctx, {
        runId: 'run-1',
        rating: 'down',
        comment: `It pasted ${SECRET}`,
        correction: `Never show ${SECRET}`,
        labels: [`label-${SECRET}`],
      });
      assert.equal(fb.comment, 'It pasted [REDACTED]');
      assert.equal(fb.correction, 'Never show [REDACTED]');
      assert.deepEqual(fb.labels, ['label-[REDACTED]']);
      const stored = [
        ...(await store.query('t1', 'run_defects', { index: 'by_run', values: ['run-1'] })),
        ...(await store.query('t1', 'feedback_records', { index: 'by_run', values: ['run-1'] })),
      ];
      assert.equal(stored.length, 2);
      assert.ok(!JSON.stringify(stored).includes(SECRET));
    } finally {
      await h.stop();
    }
  });

  it('persists defect ownerLayer and groups missing/disallowed tools and loops under capability_gap report', async () => {
    const { h, store, diagnostics, ctx } = await bootWithRun();
    try {
      const def = await diagnostics.registerDefectDefinition!(ctx, {
        id: 'missing_billing_tool',
        title: 'Missing billing connector tool',
        severity: 'high',
        ownerLayer: 'harness_tool',
      });
      assert.equal(def.ownerLayer, 'harness_tool');
      await assert.rejects(
        () =>
          diagnostics.registerDefectDefinition!(ctx, {
            id: 'bad_layer',
            title: 'Bad',
            severity: 'low',
            ownerLayer: 'invalid_layer' as unknown as 'prompt',
          }),
        /ownerLayer/
      );

      const failCtx = { ...ctx, runId: 'run-gap', taskId: 'task-gap' };
      await store.commit({
        tenantId: 't1',
        events: [
          {
            type: EVENT_ACTION_COMPLETED,
            source: 'tool-gateway',
            traceId: failCtx.traceId,
            payload: {
              runId: 'run-gap',
              taskId: 'task-gap',
              toolName: 'billing.refund',
              effect: 'execute',
              status: 'denied',
              code: 'UNKNOWN_TOOL',
            },
          },
          {
            type: EVENT_TASK_CHANGED,
            source: 'tasks',
            traceId: failCtx.traceId,
            payload: { taskId: 'task-gap', runId: 'run-gap', status: 'halted', haltCode: 'LOOP_DETECTED' },
          },
        ],
      });
      await h.kernel.drainEvents('t1');

      const report = await diagnostics.report(ctx, 'capability_gap');
      assert.equal(report.groupBy, 'capability_gap');
      const toolRow = report.rows.find((r) => r.key === 'tool:billing.refund');
      const loopRow = report.rows.find((r) => r.key === 'gap:LOOP_DETECTED');
      assert.equal(toolRow?.failed, 1);
      assert.equal(toolRow?.codes.UNKNOWN_TOOL, 1);
      assert.equal(loopRow?.failed, 1);
      assert.equal(loopRow?.codes.LOOP_DETECTED, 1);
    } finally {
      await h.stop();
    }
  });
});
