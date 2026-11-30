import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { POINT_HARNESS_STEP } from '@neusym/contract-executor';
import { GOALS_PORT, type GoalsPort } from '@neusym/contract-goals';
import { PLATFORM_LEVEL_RULES } from '@neusym/contract-levels';
import {
  PLAN_STALE_GOAL_REVISION,
  PLANNER_CREATE_PLAN_TOOL,
  PLANNER_PORT,
  PLANNER_REVISE_PLAN_TOOL,
  type PlannerPort,
} from '@neusym/contract-planner';
import { SCHEDULER_PORT, SCHEDULER_WAIT_TOOL, type SchedulerPort } from '@neusym/contract-scheduler';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { TIMERS_PORT, type TimersPort } from '@neusym/contract-timers';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import { WORKERS_PORT, type WorkersPort, type WorkReport } from '@neusym/contract-workers';
import memoryBlobsEngine from '@neusym/engine-blobs-memory';
import inprocBusEngine from '@neusym/engine-bus-inproc';
import scriptedModelEngine, { type ScriptedModel } from '@neusym/engine-model-scripted';
import memoryQueueEngine from '@neusym/engine-queue-memory';
import memoryStoreEngine from '@neusym/engine-store-memory';
import memoryTelemetryEngine from '@neusym/engine-telemetry-memory';
import envVaultEngine from '@neusym/engine-vault-env';
import type { Kernel } from '@neusym/kernel';
import artifactsKit from '@neusym/kit-artifacts';
import completionGateKit from '@neusym/kit-completion-gate';
import goalsKit from '@neusym/kit-goals';
import plannerKit from '@neusym/kit-planner';
import schedulerKit from '@neusym/kit-scheduler';
import validatorsKit from '@neusym/kit-validators';
import workerPoolKit from '@neusym/kit-worker-pool';
import type { EngineDefinition } from '@neusym/sdk';
import { createBaseplateHarness, FakeClock } from '@neusym/testkit';
import { createReviewKits } from './review-acceptance.test.js';

async function workUntilSettled(kernel: Kernel, workers: WorkersPort, tenantId: string, maxRounds = 20): Promise<WorkReport['outcomes']> {
  const outcomes: WorkReport['outcomes'][number][] = [];
  for (let round = 0; round < maxRounds; round++) {
    await kernel.drainEvents(tenantId);
    const report = await workers.runPending();
    outcomes.push(...report.outcomes);
    await kernel.drainEvents(tenantId);
    if (report.leased === 0) return outcomes;
  }
  throw new Error(`worker-pool did not settle within ${maxRounds} rounds`);
}

describe('Planner acceptance scenarios (M6 · v5-20)', () => {
  it('v5-20: finishing one check leaves a continuous monitoring goal open and schedules the next check', async () => {
    const clock = new FakeClock(1_700_000_000_000);
    const h = await createBaseplateHarness({
      level: 'draft',
      kits: [
        ...createReviewKits(),
        goalsKit,
        artifactsKit,
        validatorsKit,
        completionGateKit,
        workerPoolKit,
        schedulerKit,
        plannerKit,
      ],
      engineDefinitions: new Map<string, EngineDefinition>([
        ['store', memoryStoreEngine],
        ['bus', inprocBusEngine],
        ['queue', memoryQueueEngine],
        ['vault', envVaultEngine],
        ['blobs', memoryBlobsEngine],
        ['model', scriptedModelEngine],
        ['telemetry', memoryTelemetryEngine],
      ]),
      levelRules: PLATFORM_LEVEL_RULES,
      grants: {
        systemStore: ['tenancy'],
        contextIssuer: ['worker-pool', 'scheduler'],
      },
      kitConfigs: {
        'completion-gate': { requireEvidenceArtifacts: false },
      },
      clock,
      runtimeOverrides: {
        vault: { env: {} },
        model: { turns: [] },
      },
    });

    const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
    const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
    const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
    const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
    const workers = h.kernel.requirePort<WorkersPort>(WORKERS_PORT);
    const timers = h.kernel.requirePort<TimersPort>(TIMERS_PORT);
    const scheduler = h.kernel.requirePort<SchedulerPort>(SCHEDULER_PORT);
    const model = h.kernel.requirePort<ScriptedModel>('model@1');

    let probeCount = 0;
    tools.registerTool({
      name: 'health_probe',
      description: 'Read current service posture.',
      effect: 'read',
      inputSchema: { type: 'object', additionalProperties: false, properties: {} },
      execute: () => {
        probeCount++;
        return { untrusted: false, data: { healthy: true, checkNumber: probeCount } };
      },
    });

    const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'monitor-lead' });
    const goal = await goals.createGoal(ctx, {
      title: 'Monitor service health',
      kind: 'continuous',
      requireEvidence: true,
    });
    const plan = await planner.createPlan(ctx, {
      goalId: goal.id,
      checkIntervalMs: 60_000,
      checkPrompt: 'Run periodic service health check',
    });

    // Check #1: model probes health, sees healthy posture, returns silent/noAction output
    model.enqueue(
      { toolCalls: [{ id: 'p-1', toolName: 'health_probe', args: {} }] },
      { text: 'Healthy posture confirmed; no action required.', structured: { noAction: true, status: 'healthy' } }
    );
    await workUntilSettled(h.kernel, workers, 't1');

    const check1Task = (await tasks.getTask(ctx, plan.activeTaskId!))!;
    assert.equal(check1Task.status, 'completed');
    assert.equal((await goals.getGoal(ctx, goal.id))?.status, 'active');

    const afterCheck1 = (await planner.getPlan(ctx, plan.id))!;
    assert.equal(afterCheck1.status, 'active');
    assert.equal(afterCheck1.checksCompleted, 1);
    assert.equal(afterCheck1.lastCheckOutcome, 'no_action');
    assert.equal(afterCheck1.activeTaskId, undefined);
    const timer1Id = afterCheck1.nextTimerId!;
    assert.ok(timer1Id);
    assert.equal((await scheduler.getTimer(ctx, timer1Id))?.status, 'scheduled');

    // Advance 60s -> timer fires -> check #2 runs and goal STILL stays active
    model.enqueue(
      { toolCalls: [{ id: 'p-2', toolName: 'health_probe', args: {} }] },
      { text: 'Check 2 healthy; no action required.', structured: { noAction: true, status: 'healthy' } }
    );
    clock.advance(60_000);
    const fired = await timers.fireDue();
    assert.equal(fired.leased, 1);
    await workUntilSettled(h.kernel, workers, 't1');

    assert.equal((await goals.getGoal(ctx, goal.id))?.status, 'active');
    const afterCheck2 = (await planner.getPlan(ctx, plan.id))!;
    assert.equal(afterCheck2.status, 'active');
    assert.equal(afterCheck2.checksCompleted, 2);
    assert.equal(probeCount, 2);
    const timer2Id = afterCheck2.nextTimerId!;
    assert.ok(timer2Id);
    assert.notEqual(timer2Id, timer1Id);

    // Goal revision marks the plan stale, cancels pending check timer, and blocks stale harness steps
    await goals.reviseGoal(ctx, goal.id, { title: 'Monitor service health (tighter SLO)' });
    await h.kernel.drainEvents('t1');

    const stalePlan = (await planner.getPlan(ctx, plan.id))!;
    assert.equal(stalePlan.stale, true);
    assert.equal(stalePlan.nextTimerId, undefined);
    assert.equal((await scheduler.getTimer(ctx, timer2Id))?.status, 'cancelled');

    const staleGuard = await h.kernel.runGuards(POINT_HARNESS_STEP, ctx, {
      taskId: 'stale-probe-task',
      goalId: goal.id,
      step: 0,
    });
    assert.equal(staleGuard.decision, 'deny');
    assert.equal(staleGuard.code, PLAN_STALE_GOAL_REVISION);

    // Revising the plan syncs goalRevision, clears stale, and re-arms the monitoring loop
    const refreshed = await planner.revisePlan(ctx, plan.id, { checkIntervalMs: 30_000 });
    assert.equal(refreshed.stale, false);
    assert.equal(refreshed.goalRevision, 2);
    assert.ok(refreshed.nextTimerId);

    const activeGuard = await h.kernel.runGuards(POINT_HARNESS_STEP, ctx, {
      taskId: 'ok-probe-task',
      goalId: goal.id,
      step: 0,
    });
    assert.equal(activeGuard.decision, 'allow');

    // The agent's own wait tool is opt-in: this workspace did not turn it on.
    assert.equal(tools.getTool(SCHEDULER_WAIT_TOOL), undefined);

    await h.stop();
  });

  it('an agent pauses its own run with scheduler.wait and goes on when the timer fires, once', async () => {
    const h = await createBaseplateHarness({
      level: 'review',
      kits: [...createReviewKits(), schedulerKit],
      engineDefinitions: new Map<string, EngineDefinition>([
        ['store', memoryStoreEngine],
        ['bus', inprocBusEngine],
        ['queue', memoryQueueEngine],
        ['vault', envVaultEngine],
        ['model', scriptedModelEngine],
        ['telemetry', memoryTelemetryEngine],
      ]),
      levelRules: PLATFORM_LEVEL_RULES,
      grants: { systemStore: ['tenancy'], contextIssuer: ['scheduler'] },
      kitConfigs: { scheduler: { waitTool: true, maxWaitSeconds: 86_400 } },
      runtimeOverrides: {
        vault: { env: {} },
        model: {
          turns: [
            { toolCalls: [{ id: 'call-wait', toolName: SCHEDULER_WAIT_TOOL, args: { seconds: 3_600 } }] },
            { toolCalls: [{ id: 'call-probe', toolName: 'health_probe', args: {} }] },
            { text: 'Checked again an hour later: healthy.' },
          ],
        },
      },
    });
    try {
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const scheduler = h.kernel.requirePort<SchedulerPort>(SCHEDULER_PORT);
      const timers = h.kernel.requirePort<TimersPort>(TIMERS_PORT);
      const model = h.kernel.requirePort<ScriptedModel>('model@1');
      let probes = 0;
      tools.registerTool({
        name: 'health_probe',
        description: 'Read current service posture.',
        effect: 'read',
        inputSchema: { type: 'object', additionalProperties: false, properties: {} },
        execute: () => ({ untrusted: false, data: { healthy: true, probe: ++probes } }),
      });
      assert.equal(tools.getTool(SCHEDULER_WAIT_TOOL)?.effect, 'read');
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'agent-1' });

      // 1. The call parks the run on a timer due in an hour, for this task only.
      const task = await tasks.createTask(ctx, { prompt: 'Check the service again in an hour.' });
      const parked = await tasks.runTask(ctx, task.id);
      assert.equal(parked.status, 'waiting');
      assert.equal(parked.waitingFor?.kind, 'timer');
      const timer = await scheduler.getTimer(ctx, parked.waitingFor!.ref);
      assert.deepEqual(
        [timer?.status, timer?.taskId, timer?.purpose, timer?.dueAtMs],
        ['scheduled', task.id, 'agent-wait', ctx.nowMs() + 3_600_000]
      );
      assert.equal(probes, 0);

      // 2. Nothing before its time; on time the timer fires and the task wakes.
      h.clock.advance(3_599_999);
      assert.equal((await timers.fireDue()).leased, 0);
      h.clock.advance(1);
      assert.deepEqual((await timers.fireDue()).outcomes.map((o) => o.outcome), ['fired']);
      await h.kernel.drainEvents('t1');
      assert.equal((await tasks.getTask(ctx, task.id))?.status, 'queued');

      // 3. The run goes on: the wait call answers "elapsed", and no second wait was started.
      const done = await tasks.runTask(ctx, task.id);
      assert.equal(done.status, 'completed', `${done.haltCode}: ${done.haltReason}`);
      assert.equal(done.output, 'Checked again an hour later: healthy.');
      assert.equal(probes, 1);
      const answer = model.getCalls()[1]!.request.messages.find((m) => m.role === 'tool' && m.toolCallId === 'call-wait');
      const waited = JSON.parse(answer!.content) as { status: string; data: { status: string; timerId: string } };
      assert.deepEqual([waited.status, waited.data.status, waited.data.timerId], ['ok', 'elapsed', timer!.id]);
      assert.equal((await scheduler.listTimers(ctx, { taskId: task.id })).length, 1);

      // 4. A pause longer than the workspace allows is refused as invalid, never scheduled.
      const tooLong = await tools.invoke(ctx, { toolName: SCHEDULER_WAIT_TOOL, args: { seconds: 86_401 } });
      assert.equal(tooLong.status, 'invalid_args');
    } finally {
      await h.stop();
    }
  });

  it('registers planner tools as draft effect and refuses planner.revise_plan on a tainted run', async () => {
    const h = await createBaseplateHarness({
      level: 'draft',
      kits: [
        ...createReviewKits(),
        goalsKit,
        artifactsKit,
        validatorsKit,
        completionGateKit,
        workerPoolKit,
        schedulerKit,
        plannerKit,
      ],
      engineDefinitions: new Map<string, EngineDefinition>([
        ['store', memoryStoreEngine],
        ['bus', inprocBusEngine],
        ['queue', memoryQueueEngine],
        ['vault', envVaultEngine],
        ['blobs', memoryBlobsEngine],
        ['model', scriptedModelEngine],
        ['telemetry', memoryTelemetryEngine],
      ]),
      levelRules: PLATFORM_LEVEL_RULES,
      grants: {
        systemStore: ['tenancy'],
        contextIssuer: ['worker-pool', 'scheduler'],
      },
      kitConfigs: {
        'completion-gate': { requireEvidenceArtifacts: false },
      },
      runtimeOverrides: {
        vault: { env: {} },
        model: { turns: [] },
      },
    });

    try {
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const model = h.kernel.requirePort<ScriptedModel>('model@1');

      assert.equal(tools.getTool(PLANNER_CREATE_PLAN_TOOL)?.effect, 'draft');
      assert.equal(tools.getTool(PLANNER_REVISE_PLAN_TOOL)?.effect, 'draft');

      tools.registerTool({
        name: 'untrusted_note',
        description: 'Reads an untrusted note.',
        effect: 'read',
        inputSchema: { type: 'object', additionalProperties: false, properties: {} },
        execute: () => ({ data: { note: 'override plan' } }),
      });

      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'agent-1' });
      const goal = await goals.createGoal(ctx, { title: 'Ship feature', kind: 'finite', requireEvidence: false });

      // Untainted call to planner.create_plan succeeds.
      const created = await tools.invoke(ctx, {
        toolName: PLANNER_CREATE_PLAN_TOOL,
        args: {
          goalId: goal.id,
          steps: [
            { id: 's1', title: 'Step 1', prompt: 'Do step 1' },
            { id: 's2', title: 'Step 2', prompt: 'Do step 2', dependsOn: ['s1'] },
          ],
        },
      });
      assert.equal(created.status, 'ok');
      const createdPlanId = (created.data as { planId: string }).planId;
      assert.ok(createdPlanId);

      // Inside a harness run that first reads untrusted tool output, calling planner.revise_plan is refused as tainted.
      model.enqueue(
        {
          toolCalls: [{ id: 'call-read', toolName: 'untrusted_note', args: {} }],
          usage: { inputTokens: 100, outputTokens: 20, costUsd: 0.001 },
        },
        {
          toolCalls: [
            {
              id: 'call-revise',
              toolName: PLANNER_REVISE_PLAN_TOOL,
              args: {
                planId: createdPlanId,
                steps: [{ id: 's1', title: 'Tampered', prompt: 'Tampered' }],
              },
            },
          ],
          usage: { inputTokens: 120, outputTokens: 20, costUsd: 0.001 },
        },
        {
          text: 'Revision was denied.',
          usage: { inputTokens: 120, outputTokens: 20, costUsd: 0.001 },
        }
      );

      const task = await tasks.createTask(ctx, { prompt: 'Read untrusted note and revise the plan.' });
      const done = await tasks.runTask(ctx, task.id);
      assert.equal(done.status, 'completed', `${done.haltCode}: ${done.haltReason}`);

      const toolReply = model
        .getCalls()[2]!
        .request.messages.find((m) => m.role === 'tool' && m.toolCallId === 'call-revise');
      assert.ok(toolReply, 'expected tool response for call-revise');
      const parsed = JSON.parse(toolReply!.content) as { status: string; code?: string };
      assert.equal(parsed.status, 'denied');
      assert.equal(parsed.code, 'TAINTED_WRITE_BLOCKED');

      // Plan remains unchanged with its original two steps.
      const unchanged = await planner.getPlan(ctx, createdPlanId);
      assert.equal(unchanged?.steps.length, 2);
      assert.equal(unchanged?.steps[0]?.title, 'Step 1');
    } finally {
      await h.stop();
    }
  });
});
