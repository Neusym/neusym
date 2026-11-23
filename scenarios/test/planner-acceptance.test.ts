import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { POINT_HARNESS_STEP } from '@nsym/contract-executor';
import { GOALS_PORT, type GoalsPort } from '@nsym/contract-goals';
import { PLATFORM_LEVEL_RULES } from '@nsym/contract-levels';
import { PLAN_STALE_GOAL_REVISION, PLANNER_PORT, type PlannerPort } from '@nsym/contract-planner';
import { SCHEDULER_PORT, type SchedulerPort } from '@nsym/contract-scheduler';
import { TASKS_PORT, type TasksPort } from '@nsym/contract-tasks';
import { TIMERS_PORT, type TimersPort } from '@nsym/contract-timers';
import { TOOLS_PORT, type ToolsPort } from '@nsym/contract-tools';
import { WORKERS_PORT, type WorkersPort, type WorkReport } from '@nsym/contract-workers';
import memoryBlobsEngine from '@nsym/engine-blobs-memory';
import inprocBusEngine from '@nsym/engine-bus-inproc';
import scriptedModelEngine, { type ScriptedModel } from '@nsym/engine-model-scripted';
import memoryQueueEngine from '@nsym/engine-queue-memory';
import memoryStoreEngine from '@nsym/engine-store-memory';
import memoryTelemetryEngine from '@nsym/engine-telemetry-memory';
import envVaultEngine from '@nsym/engine-vault-env';
import type { Kernel } from '@nsym/kernel';
import artifactsKit from '@nsym/kit-artifacts';
import completionGateKit from '@nsym/kit-completion-gate';
import goalsKit from '@nsym/kit-goals';
import plannerKit from '@nsym/kit-planner';
import schedulerKit from '@nsym/kit-scheduler';
import validatorsKit from '@nsym/kit-validators';
import workerPoolKit from '@nsym/kit-worker-pool';
import type { EngineDefinition } from '@nsym/sdk';
import { createBaseplateHarness, FakeClock } from '@nsym/testkit';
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

    await h.stop();
  });
});
