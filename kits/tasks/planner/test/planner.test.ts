import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { POINT_CONTEXT_BUILD, POINT_HARNESS_STEP } from '@nsym/contract-executor';
import { GOALS_PORT, type GoalsPort } from '@nsym/contract-goals';
import {
  PLAN_INACTIVE,
  PLAN_STALE_GOAL_REVISION,
  PLANNER_PORT,
  buildPlannerContractCases,
  type PlannerPort,
} from '@nsym/contract-planner';
import { TASKS_PORT, type TasksPort } from '@nsym/contract-tasks';
import { TIMERS_PORT, type TimersPort } from '@nsym/contract-timers';
import inprocBusEngine from '@nsym/engine-bus-inproc';
import memoryQueueEngine from '@nsym/engine-queue-memory';
import memoryStoreEngine from '@nsym/engine-store-memory';
import budgetKit from '@nsym/kit-budget';
import goalsKit from '@nsym/kit-goals';
import schedulerKit from '@nsym/kit-scheduler';
import tasksKit from '@nsym/kit-tasks';
import toolGatewayKit from '@nsym/kit-tool-gateway';
import { EMPTY_CONFIG_SCHEMA, type EngineDefinition, type KitDefinition } from '@nsym/sdk';
import { bootKitInIsolation } from '@nsym/testkit';
import plannerKit from '../src/index.js';

function engines(): Map<string, EngineDefinition> {
  return new Map<string, EngineDefinition>([
    ['store', memoryStoreEngine],
    ['bus', inprocBusEngine],
    ['queue', memoryQueueEngine],
  ]);
}

const allowCompleteKit: KitDefinition = {
  manifest: {
    id: 'stub-complete-auth',
    version: '0.1.0',
    needs: { minLevel: 'draft' },
    provides: [],
    requires: [],
    optional: [],
    owns: [],
    collections: [],
    runs: [],
    authorityFor: ['task.complete'],
    contributes: [{ point: 'task.complete', kind: 'guard', stage: 'allow', phase: 'authority' }],
    events: { publishes: [], listens: [] },
    configSchema: EMPTY_CONFIG_SCHEMA,
  },
  create: () => ({ guards: { allow: () => ({ decision: 'allow' }) } }),
};

describe('@nsym/kit-planner (standalone + planner@1 contract suite)', () => {
  for (const tc of buildPlannerContractCases(async () => {
    const h = await bootKitInIsolation(plannerKit, {
      level: 'draft',
      engineDefinitions: engines(),
      extraKits: [goalsKit, tasksKit, budgetKit, schedulerKit, toolGatewayKit, allowCompleteKit],
      grants: { contextIssuer: ['scheduler'] },
    });
    const timers = h.kernel.requirePort<TimersPort>(TIMERS_PORT);
    return {
      planner: h.kernel.requirePort<PlannerPort>(PLANNER_PORT),
      goals: h.kernel.requirePort<GoalsPort>(GOALS_PORT),
      tasks: h.kernel.requirePort<TasksPort>(TASKS_PORT),
      ctx: h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' }),
      otherTenantCtx: h.kernel.createContext({ tenantId: 't2', actorId: 'lead-1' }),
      advanceMs: (ms: number) => h.clock.advance(ms),
      fireDueTimers: () => timers.fireDue(),
      drainEvents: (tenantId: string) => h.kernel.drainEvents(tenantId),
      cleanup: () => h.stop(),
    };
  })) {
    it(`contract: ${tc.name}`, () => tc.run());
  }

  it('provides trusted active-plan context collector and enforces plan-progress guard', async () => {
    const h = await bootKitInIsolation(plannerKit, {
      level: 'draft',
      engineDefinitions: engines(),
      extraKits: [goalsKit, tasksKit, budgetKit, schedulerKit, toolGatewayKit, allowCompleteKit],
      grants: { contextIssuer: ['scheduler'] },
    });
    const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
    const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
    const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });

    const goal = await goals.createGoal(ctx, {
      title: 'Monitor endpoint health',
      kind: 'continuous',
      requireEvidence: false,
    });
    const plan = await planner.createPlan(ctx, {
      goalId: goal.id,
      checkIntervalMs: 30_000,
    });

    const collected = await h.kernel.runContextPipeline(POINT_CONTEXT_BUILD, ctx, { goalId: goal.id }, []);
    const planItem = collected.find((i) => i.kind === 'plan');
    assert.ok(planItem);
    assert.equal(planItem.source, 'policy');
    assert.equal(planItem.tainted, false);

    assert.equal(
      (await h.kernel.runGuards(POINT_HARNESS_STEP, ctx, { taskId: plan.activeTaskId, goalId: goal.id, step: 0 }))
        .decision,
      'allow'
    );

    await goals.reviseGoal(ctx, goal.id, { title: 'Updated SLO' });
    await h.kernel.drainEvents('t1');

    const staleGuard = await h.kernel.runGuards(POINT_HARNESS_STEP, ctx, {
      taskId: plan.activeTaskId,
      goalId: goal.id,
      step: 0,
    });
    assert.equal(staleGuard.decision, 'deny');
    assert.equal(staleGuard.code, PLAN_STALE_GOAL_REVISION);

    await planner.revisePlan(ctx, plan.id, {});
    await planner.setPlanStatus(ctx, plan.id, 'paused');
    const pausedGuard = await h.kernel.runGuards(POINT_HARNESS_STEP, ctx, {
      taskId: plan.activeTaskId,
      goalId: goal.id,
      step: 0,
    });
    assert.equal(pausedGuard.decision, 'deny');
    assert.equal(pausedGuard.code, PLAN_INACTIVE);
    await h.stop();
  });
});
