import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { POINT_CONTEXT_BUILD, POINT_HARNESS_STEP } from '@nsym/contract-executor';
import { GOALS_PORT, type GoalsPort } from '@nsym/contract-goals';
import {
  PLAN_BUDGET_LIMIT_EXCEEDED,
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
import { EMPTY_CONFIG_SCHEMA, type CommitRequest, type EngineDefinition, type KitDefinition, type StoreSlot } from '@nsym/sdk';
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

  it('review #49/#52: a step whose task could not be created is started on redelivery, and never orphaned', async () => {
    // The store refuses the commit that creates the second step's task, once.
    let refuseNextTaskCreate = false;
    let refused = 0;
    const flakyStore: EngineDefinition = {
      ...memoryStoreEngine,
      async create(env, config) {
        const inner = (await memoryStoreEngine.create(env, config)) as StoreSlot;
        return new Proxy(inner, {
          get(target, prop, receiver) {
            const value = Reflect.get(target, prop, receiver) as unknown;
            if (typeof value !== 'function') return value;
            const bound = (value as (...args: unknown[]) => unknown).bind(target);
            if (prop !== 'commit') return bound;
            return async (request: CommitRequest) => {
              const createsTask = request.writes?.some((w) => w.kind === 'put' && w.collection === 'tasks' && w.expectedVersion === 0);
              if (refuseNextTaskCreate && createsTask) {
                refuseNextTaskCreate = false;
                refused++;
                throw new Error('store briefly unavailable');
              }
              return bound(request);
            };
          },
        });
      },
    };
    const h = await bootKitInIsolation(plannerKit, {
      level: 'draft',
      engineDefinitions: new Map<string, EngineDefinition>([...engines(), ['store', flakyStore]]),
      extraKits: [goalsKit, tasksKit, budgetKit, schedulerKit, toolGatewayKit, allowCompleteKit],
      grants: { contextIssuer: ['scheduler'] },
    });
    try {
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });
      tasks.registerExecutor(async (runCtx, task) => (await tasks.completeTask(runCtx, task.id, { output: 'done' })).task);
      const goal = await goals.createGoal(ctx, { title: 'Two steps', kind: 'finite', requireEvidence: false });
      const plan = await planner.createPlan(ctx, {
        goalId: goal.id,
        steps: [
          { id: 'step-1', title: 'One', prompt: 'Do one' },
          { id: 'step-2', title: 'Two', prompt: 'Do two' },
        ],
      });

      refuseNextTaskCreate = true;
      await tasks.runTask(ctx, plan.activeTaskId!);
      for (let i = 0; i < 5; i++) {
        await h.kernel.drainEvents('t1');
        h.clock.advance(60_000);
      }
      assert.equal(refused, 1);
      const mid = (await planner.getPlan(ctx, plan.id))!;
      assert.equal(mid.steps[1]!.status, 'running', 'the second step was started on redelivery');
      assert.ok(mid.activeTaskId);
      assert.equal(mid.steps[1]!.taskId, mid.activeTaskId);
      assert.equal(mid.subtasksCreated, 2);
      // Every task the planner created belongs to the plan: none is orphaned.
      const created: string[] = [];
      for (const status of ['queued', 'running', 'waiting', 'reconciling', 'completed', 'halted', 'blocked_output', 'failed']) {
        const docs = await h.store.query<{ goalId?: string }>('t1', 'tasks', { index: 'by_status', values: [status] });
        created.push(...docs.filter((d) => d.data.goalId === goal.id).map((d) => d.id));
      }
      created.sort();
      assert.deepEqual(created, [mid.steps[0]!.taskId, mid.steps[1]!.taskId].sort());
    } finally {
      await h.stop();
    }
  });

  it('contract review #18: a plan out of subtasks pauses with MAX_SUBTASKS_EXCEEDED and refuses to resume', async () => {
    const h = await bootKitInIsolation(plannerKit, {
      level: 'draft',
      engineDefinitions: engines(),
      extraKits: [goalsKit, tasksKit, budgetKit, schedulerKit, toolGatewayKit, allowCompleteKit],
      grants: { contextIssuer: ['scheduler'] },
      kitConfig: { maxSubtasksPerGoal: 1 },
    });
    try {
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });
      tasks.registerExecutor(async (runCtx, task) => (await tasks.completeTask(runCtx, task.id, { output: 'ok' })).task);
      const goal = await goals.createGoal(ctx, { title: 'Watch', kind: 'continuous', requireEvidence: false });
      const plan = await planner.createPlan(ctx, { goalId: goal.id, checkIntervalMs: 10_000 });
      await tasks.runTask(ctx, plan.activeTaskId!);
      await h.kernel.drainEvents('t1');

      const capped = (await planner.getPlan(ctx, plan.id))!;
      assert.equal(capped.status, 'paused');
      assert.equal(capped.haltCode, PLAN_BUDGET_LIMIT_EXCEEDED);
      assert.equal(capped.nextTimerId, undefined);
      await assert.rejects(
        planner.setPlanStatus(ctx, plan.id, 'active'),
        (err: unknown) => (err as { code?: unknown }).code === PLAN_BUDGET_LIMIT_EXCEEDED
      );
    } finally {
      await h.stop();
    }
  });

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
