import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { EVENT_MODEL_CALLED, type ModelCalledPayload } from '@neusym/contract-executor';
import { DIAGNOSTICS_PORT, type DiagnosticsPort } from '@neusym/contract-diagnostics';
import {
  EVENT_GUARD_REFUSED,
  KERNEL_EVENT_SOURCE,
  KERNEL_EVENT_TYPES,
  PLATFORM_EVENTS,
  type GuardRefusedPayload,
} from '@neusym/contract-events';
import { EVALS_PORT, type EvalsPort, EVENT_EVAL_COMPLETED } from '@neusym/contract-evals';
import { INTAKE_PORT, type IntakePort } from '@neusym/contract-intake';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import type { TelemetrySpan } from '@neusym/contract-telemetry';
import { type ActionCompletedPayload, EVENT_ACTION_COMPLETED, type ToolDefinition, TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import scriptedModelDriver, { type ScriptedModel, type ScriptedTurn } from '@neusym/driver-model-scripted';
import memoryStoreDriver from '@neusym/driver-store-memory';
import memoryTelemetryDriver, { type MemoryTelemetry } from '@neusym/driver-telemetry-memory';
import envVaultDriver from '@neusym/driver-vault-env';
import { createDemoTools } from '@neusym/example-connector-demo';
import budgetKit from '@neusym/kit-budget';
import diagnosticsKit from '@neusym/kit-diagnostics';
import evalsKit from '@neusym/kit-evals';
import harnessKit from '@neusym/kit-harness';
import injectionGuardKit from '@neusym/kit-injection-guard';
import intakeKit from '@neusym/kit-intake';
import observabilityKit from '@neusym/kit-observability';
import secretsKit from '@neusym/kit-secrets';
import tasksKit from '@neusym/kit-tasks';
import tenancyKit from '@neusym/kit-tenancy';
import toolGatewayKit from '@neusym/kit-tool-gateway';
import type { DriverDefinition, RuntimeContext } from '@neusym/sdk';
import { createBaseplateHarness } from '@neusym/testkit';

const PRODUCER = { id: 'cli', token: 'cli-token' };

/** The nine review kits plus the learning-loop kits: diagnostics and evals. */
async function bootLearningWorkspace(opts: { turns?: ScriptedTurn[]; kitConfigs?: Record<string, Record<string, unknown>> } = {}) {
  const kits = [
    tenancyKit,
    secretsKit,
    injectionGuardKit,
    budgetKit,
    toolGatewayKit,
    tasksKit,
    intakeKit,
    harnessKit,
    observabilityKit,
    diagnosticsKit,
    evalsKit,
  ];
  const harness = await createBaseplateHarness({
    level: 'review',
    kits,
    driverDefinitions: new Map<string, DriverDefinition>([
      ['store', memoryStoreDriver],
      ['bus', inprocBusDriver],
      ['vault', envVaultDriver],
      ['model', scriptedModelDriver],
      ['telemetry', memoryTelemetryDriver],
    ]),
    runtimeOverrides: { vault: { env: {} }, model: { turns: opts.turns ?? [] } },
    kitConfigs: opts.kitConfigs,
    grants: { systemStore: ['tenancy'] },
  });
  const intake = harness.kernel.requirePort<IntakePort>(INTAKE_PORT);
  /** The tenants the producer is registered in (a registration authenticates it in one tenant). */
  const registeredIn = new Set<string>();
  const tasks = harness.kernel.requirePort<TasksPort>(TASKS_PORT);

  /** Admits a prompt as the CLI producer, runs it, delivers its events, and returns task and run. */
  const runPrompt = async (ctx: RuntimeContext, prompt: string, eventId: string) => {
    if (!registeredIn.has(ctx.tenantId)) {
      await intake.registerTrustedProducer(ctx, PRODUCER.id, PRODUCER.token);
      registeredIn.add(ctx.tenantId);
    }
    const admitted = await intake.admit(ctx, {
      source: PRODUCER.id,
      producerToken: PRODUCER.token,
      eventId,
      declaredTenantId: ctx.tenantId,
      prompt,
    });
    assert.equal(admitted.status, 'accepted');
    let error: unknown;
    try {
      await tasks.runTask(ctx, admitted.taskId!);
    } catch (err) {
      error = err;
    }
    await harness.kernel.drainEvents(ctx.tenantId);
    const task = (await tasks.getTask(ctx, admitted.taskId!))!;
    const run = (await tasks.getLatestRunForTask(ctx, task.id))!;
    return { task, run, error };
  };

  return {
    ...harness,
    runPrompt,
    tasks,
    model: harness.kernel.requirePort<ScriptedModel>('model@1'),
    telemetry: harness.kernel.requirePort<MemoryTelemetry>('telemetry@1'),
    tools: harness.kernel.requirePort<ToolsPort>(TOOLS_PORT),
    diagnostics: harness.kernel.requirePort<DiagnosticsPort>(DIAGNOSTICS_PORT),
    evals: harness.kernel.requirePort<EvalsPort>(EVALS_PORT),
  };
}

const writeTool: ToolDefinition = {
  name: 'wire_payment',
  description: 'Transfers money externally.',
  effect: 'execute',
  inputSchema: { type: 'object', properties: { amount: { type: 'number' } } },
  execute: () => ({ data: { sent: true } }),
};

function childrenOf(spans: readonly TelemetrySpan[], parent: TelemetrySpan): TelemetrySpan[] {
  return spans.filter((s) => s.parentSpanId === parent.spanId);
}

describe('Learning loop (M1.5): trace → diagnose → feedback → replay', () => {
  it("v5-33: a run's model calls, tool outcomes and guard decisions form one span tree, failures included", async () => {
    const ws = await bootLearningWorkspace({
      turns: [
        {
          toolCalls: [
            { id: 'tc1', toolName: 'demo_inspect', args: { itemId: 'item-1' } },
            { id: 'tc2', toolName: 'wire_payment', args: { amount: 5 } },
            { id: 'tc3', toolName: 'made_up_tool', args: {} },
          ],
        },
        { text: 'item-1 is healthy; no payment was made.' },
      ],
    });
    for (const t of createDemoTools()) ws.tools.registerTool(t);
    ws.tools.registerTool(writeTool);
    const ctx = ws.kernel.createContext({ tenantId: 't1' });

    const { task, run } = await ws.runPrompt(ctx, 'Inspect item-1 and pay', 'e-33');
    assert.equal(task.status, 'completed');

    const spans = ws.telemetry.getSpans().filter((s) => s.runId === run.id);
    const root = spans.find((s) => s.name === 'task.run')!;
    assert.equal(root.kitId, 'tasks');
    assert.equal(root.attributes?.status, 'completed');
    assert.ok(spans.every((s) => s.traceId === ctx.traceId));

    // The run's tree: step-0 context, then one span per step. Listeners' work on the run's events
    // (one delivery span each) nests under the span that committed the event.
    const isDelivery = (s: TelemetrySpan) => s.attributes?.kind === 'delivery';
    const rootChildren = childrenOf(spans, root).filter((s) => !isDelivery(s)).map((s) => s.name);
    assert.deepEqual(rootChildren, ['context context.build', 'agent.step', 'agent.step']);
    const deliveries = childrenOf(spans, root).filter(isDelivery);
    assert.ok(deliveries.length > 0 && deliveries.every((s) => s.name === 'event task.changed' && s.kitId !== undefined));
    const [step0] = childrenOf(spans, root).filter((s) => s.name === 'agent.step');
    const step0Children = childrenOf(spans, step0!);
    assert.deepEqual(
      step0Children.map((s) => s.name),
      [
        'guard harness.step',
        'model.call',
        'tool.call',
        'context context.build',
        'tool.call',
        'context context.build',
        'tool.call',
        'context context.build',
      ]
    );

    const toolSpans = step0Children.filter((s) => s.name === 'tool.call');
    assert.deepEqual(
      toolSpans.map((s) => [s.attributes?.tool, s.attributes?.status, s.attributes?.code, s.attributes?.decidedBy, s.status]),
      [
        ['demo_inspect', 'ok', undefined, undefined, 'ok'],
        ['wire_payment', 'denied', 'LEVEL_CEILING_DENIED', 'kernel', 'error'],
        ['made_up_tool', 'invalid_args', 'UNKNOWN_TOOL', undefined, 'error'],
      ]
    );
    // An authorized call shows every guard stage's vote, and the execution chain.
    const okCall = toolSpans[0]!;
    const authorize = childrenOf(spans, okCall).find((s) => s.name === 'guard action.authorize')!;
    assert.equal(authorize.attributes?.decision, 'allow');
    assert.deepEqual(
      childrenOf(spans, authorize).map((s) => s.kitId).sort(),
      ['budget', 'injection-guard', 'tenancy']
    );
    assert.ok(childrenOf(spans, okCall).some((s) => s.name === 'intercept action.execute'));

    // Each event names the span it was committed in, so events and spans join.
    const events = await ws.store.readEvents({ tenantId: 't1' });
    const outcomes = events.filter((e) => e.type === EVENT_ACTION_COMPLETED && e.runId === run.id);
    assert.deepEqual(
      outcomes.map((e) => [(e.payload as ActionCompletedPayload).status, e.spanId]),
      toolSpans.map((s) => [s.attributes?.status, s.spanId])
    );
    const modelEvents = events.filter((e) => e.type === EVENT_MODEL_CALLED && e.runId === run.id);
    const modelSpans = spans.filter((s) => s.name === 'model.call');
    assert.deepEqual(modelEvents.map((e) => e.spanId), modelSpans.map((s) => s.spanId));
    assert.match((modelEvents[0]!.payload as ModelCalledPayload).manifestId ?? '', /^rm_/);
    assert.ok(ws.telemetry.getEvents().some((e) => e.name === EVENT_ACTION_COMPLETED && e.runId === run.id && e.spanId));

    // The kernel records the refused call as `guard.refused` in the guard's span, and diagnostics
    // counts it on the run by point and decider.
    const refusals = events.filter((e) => e.type === EVENT_GUARD_REFUSED && e.runId === run.id);
    assert.deepEqual(
      refusals.map((e) => [e.source, e.spanId, e.payload]),
      [
        [
          KERNEL_EVENT_SOURCE,
          childrenOf(spans, toolSpans[1]!).find((s) => s.name === 'guard action.authorize')?.spanId,
          {
            point: 'action.authorize',
            decision: 'deny',
            code: 'LEVEL_CEILING_DENIED',
            decidedBy: 'kernel',
            toolName: 'wire_payment',
            effect: 'execute',
          } satisfies GuardRefusedPayload,
        ],
      ]
    );
    const refusedRun = await ws.diagnostics.getRun(ctx, run.id);
    assert.equal(refusedRun?.refusals, 1);
    assert.deepEqual(refusedRun?.refusedBy['action.authorize kernel']?.codes, { LEVEL_CEILING_DENIED: 1 });
    // contract-events declares exactly the kernel's own event types, as published by the kernel.
    assert.deepEqual(
      PLATFORM_EVENTS.filter((e) => e.publisher === 'kernel').map((e) => e.type),
      [...KERNEL_EVENT_TYPES]
    );

    // A model call that throws is on the record: failed span, failed event, interrupted run.
    ws.model.enqueue(() => {
      throw new Error('upstream 503: service unavailable');
    });
    const failed = await ws.runPrompt(ctx, 'Inspect item-2', 'e-33b');
    assert.match(String(failed.error), /503/);
    assert.equal(failed.task.status, 'running');
    const failedCall = ws.telemetry.getSpans().find((s) => s.runId === failed.run.id && s.name === 'model.call')!;
    assert.deepEqual([failedCall.status, failedCall.attributes?.['error.code']], ['error', 'MODEL_CALL_FAILED']);
    const summary = await ws.diagnostics.getRun(ctx, failed.run.id);
    assert.equal(summary?.category, 'model_error');
    assert.equal(summary?.lastModelError?.message, 'upstream 503: service unavailable');
    await ws.stop();
  });

  it('v5-34: failed runs are classified by cause and grouped by run manifest, model and tool', async () => {
    const ws = await bootLearningWorkspace();
    for (const t of createDemoTools()) ws.tools.registerTool(t);
    ws.tools.registerTool({
      name: 'stale_feed',
      description: 'A feed whose data is always too old.',
      effect: 'read',
      inputSchema: { type: 'object', properties: {} },
      dataContract: { maxAgeMs: 1_000 },
      execute: (_args, { ctx }) => ({ data: { items: [] }, fetchedAtMs: ctx.nowMs() - 60_000 }),
    });
    const ctx = ws.kernel.createContext({ tenantId: 't1' });
    const inspect = { toolCalls: [{ id: 'i', toolName: 'demo_inspect', args: { itemId: 'item-1' } }] };

    ws.model.enqueue(inspect, { text: 'item-1 is healthy' });
    const ok = await ws.runPrompt(ctx, 'one', 'e1');
    ws.model.enqueue(inspect, inspect, inspect);
    const loop = await ws.runPrompt(ctx, 'two', 'e2');
    ws.model.enqueue({ toolCalls: [{ id: 's', toolName: 'stale_feed', args: {} }] }, { text: 'The feed was stale.' });
    const stale = await ws.runPrompt(ctx, 'three', 'e3');

    // A changed tool set is a changed setup: later runs pin a new manifest.
    ws.tools.registerTool({
      name: 'extra_lookup',
      description: 'Another read.',
      effect: 'read',
      inputSchema: { type: 'object', properties: {} },
      execute: () => ({ data: {} }),
    });
    ws.model.enqueue({ text: 'done' });
    const okB = await ws.runPrompt(ctx, 'four', 'e4');
    ws.model.enqueue(() => {
      throw new Error('upstream 429');
    });
    const errB = await ws.runPrompt(ctx, 'five', 'e5');

    const summaries = await Promise.all([ok, loop, stale, okB, errB].map((r) => ws.diagnostics.getRun(ctx, r.run.id)));
    assert.deepEqual(
      summaries.map((s) => s?.category),
      ['ok', 'loop', 'ok', 'ok', 'model_error']
    );
    const [manifestA, manifestB] = [summaries[0]!.manifestId!, summaries[3]!.manifestId!];
    assert.notEqual(manifestA, manifestB);
    assert.equal(summaries[1]!.manifestId, manifestA);

    const byCategory = await ws.diagnostics.report(ctx, 'category');
    assert.deepEqual([byCategory.runs, byCategory.failedRuns], [5, 2]);
    assert.deepEqual(
      Object.fromEntries(byCategory.rows.map((r) => [r.key, r.total])),
      { ok: 3, loop: 1, model_error: 1 }
    );
    assert.deepEqual(byCategory.rows.find((r) => r.key === 'loop')?.codes, { LOOP_DETECTED: 1 });

    const byManifest = await ws.diagnostics.report(ctx, 'manifest');
    const rowOf = (key: string) => byManifest.rows.find((r) => r.key === key)!;
    assert.deepEqual([rowOf(manifestA).total, rowOf(manifestA).failed], [3, 1]);
    assert.deepEqual([rowOf(manifestB).total, rowOf(manifestB).failed], [2, 1]);

    const byTool = await ws.diagnostics.report(ctx, 'tool');
    const staleRow = byTool.rows.find((r) => r.key === 'stale_feed')!;
    assert.deepEqual([staleRow.total, staleRow.failed, staleRow.codes], [1, 1, { STALE_CONNECTOR_PAYLOAD: 1 }]);
    // The loop halted before its third identical call ran.
    assert.deepEqual(byTool.rows.find((r) => r.key === 'demo_inspect')?.total, 3);

    const byModel = await ws.diagnostics.report(ctx, 'model');
    assert.equal(byModel.rows.find((r) => r.key === 'scripted-v1')?.total, 4);
    assert.deepEqual((await ws.diagnostics.listRuns(ctx, { category: 'loop' })).map((r) => r.runId), [loop.run.id]);
    await ws.stop();
  });

  it('v5-35: a run rated down becomes an eval case that replays against recorded tool results and reports fixed or regressed', async () => {
    const ws = await bootLearningWorkspace({ kitConfigs: { evals: { autoCaptureSuite: 'rated-down' } } });
    let liveLookups = 0;
    ws.tools.registerTool({
      name: 'inventory_lookup',
      description: 'Reads an item status.',
      effect: 'read',
      inputSchema: { type: 'object', required: ['itemId'], properties: { itemId: { type: 'string' } } },
      execute: (args) => {
        liveLookups++;
        return { data: { itemId: args.itemId, status: 'degraded' } };
      },
    });
    const ctx = ws.kernel.createContext({ tenantId: 't1' });
    const lookup = (id: string, itemId: string): ScriptedTurn => ({
      toolCalls: [{ id, toolName: 'inventory_lookup', args: { itemId } }],
    });

    // A wrong answer, rated down by a person: it is captured automatically.
    ws.model.enqueue(lookup('a1', 'item-1'), { text: 'item-1 is healthy' });
    const wrong = await ws.runPrompt(ctx, 'How is item-1?', 'e-wrong');
    await ws.diagnostics.recordFeedback(ctx, { taskId: wrong.task.id, rating: 'down', correction: 'item-1 is degraded' });
    await ws.kernel.drainEvents('t1');

    // A good answer, captured by hand with what it must keep saying.
    ws.model.enqueue(lookup('b1', 'item-2'), { text: 'item-2 is degraded' });
    const right = await ws.runPrompt(ctx, 'How is item-2?', 'e-right');
    await ws.evals.captureCase(ctx, { suite: 'rated-down', taskId: right.task.id, expect: { outputIncludes: ['degraded'] } });

    const cases = await ws.evals.listCases(ctx, 'rated-down');
    assert.deepEqual(
      cases.map((c) => [c.source.runId, c.baselinePassed, c.recordedTools.map((t) => t.data)]),
      [
        [wrong.run.id, false, [{ itemId: 'item-1', status: 'degraded' }]],
        [right.run.id, true, [{ itemId: 'item-2', status: 'degraded' }]],
      ]
    );

    // The candidate now answers the first case right and the second wrong.
    const liveBeforeReplay = liveLookups;
    ws.model.enqueue(lookup('r1', 'item-1'), { text: 'item-1 is degraded' }, lookup('r2', 'item-2'), { text: 'item-2 looks fine' });
    const report = await ws.evals.runSuite(ctx, 'rated-down');
    assert.deepEqual(report.cases.map((c) => c.verdict), ['fixed', 'regressed']);
    assert.deepEqual([report.fixed, report.regressed, report.passRate], [1, 1, 0.5]);
    assert.deepEqual(report.cases[1]!.attempts[0]!.failures, ['answer does not contain "degraded"']);
    assert.equal(liveLookups, liveBeforeReplay, 'replays are answered from the recording, never the live tool');

    // Replays are shadow runs: on the record, but kept out of live diagnostics.
    await ws.kernel.drainEvents('t1');
    const live = await ws.diagnostics.listRuns(ctx);
    const all = await ws.diagnostics.listRuns(ctx, { includeShadow: true });
    assert.equal(live.length, 2);
    assert.deepEqual(all.filter((r) => r.mode === 'shadow').length, 2);
    assert.ok((await ws.store.readEvents({ tenantId: 't1' })).some((e) => e.type === EVENT_EVAL_COMPLETED));
    await ws.stop();
  });
});
