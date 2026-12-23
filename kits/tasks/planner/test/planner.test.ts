import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CONTEXT_KIND_INPUT_TAINT, POINT_CONTEXT_BUILD, POINT_HARNESS_STEP } from '@neusym/contract-executor';
import { GOALS_PORT, type GoalsPort } from '@neusym/contract-goals';
import { ARTIFACTS_PORT, type ArtifactsPort } from '@neusym/contract-artifacts';
import { CONVERGENCE_PORT, type ConvergencePort, type RecordConvergenceAttemptInput } from '@neusym/contract-convergence';
import {
  CODE_INVALID_PLAN_CYCLE,
  CODE_INVALID_PLAN_DEPENDENCY,
  CODE_INVALID_STEP_REFERENCE,
  CODE_INVALID_STEP_RETRY,
  CODE_PLAN_PRIORITY_FORBIDDEN,
  CODE_PLAN_PROCEDURE_INPUT_FORBIDDEN,
  HALT_PLAN_CANCELLED,
  PLAN_RETRY_CONTEXT_KIND,
  HALT_PLAN_REVISED,
  EVENT_PLAN_BUDGET_EXHAUSTED,
  PLAN_BUDGET_BLOCKED,
  PLAN_BUDGET_LIMIT_EXCEEDED,
  PLAN_INACTIVE,
  PLAN_STALE_GOAL_REVISION,
  PLAN_STEP_CONTEXT_KIND,
  PLAN_STEP_FAILED,
  PLANNER_CREATE_PLAN_TOOL,
  PLANNER_PORT,
  PLANNER_REVISE_PLAN_TOOL,
  buildPlannerContractCases,
  type PlanBudgetExhaustedPayload,
  type PlanRecord,
  type PlanStepInput,
  type PlannerPort,
} from '@neusym/contract-planner';
import { BUDGET_PORT, type BudgetPort } from '@neusym/contract-budget';
import { REDACTOR_CONTRACT, REDACTOR_PORT, type RedactorPort } from '@neusym/contract-redactor';
import { EVENT_TASK_CHANGED, TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { TIMERS_PORT, type TimersPort } from '@neusym/contract-timers';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import memoryBlobsDriver from '@neusym/driver-blobs-memory';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryQueueDriver from '@neusym/driver-queue-memory';
import memoryStoreDriver from '@neusym/driver-store-memory';
import artifactsKit from '@neusym/kit-artifacts';
import budgetKit from '@neusym/kit-budget';
import goalsKit from '@neusym/kit-goals';
import schedulerKit from '@neusym/kit-scheduler';
import tasksKit from '@neusym/kit-tasks';
import toolGatewayKit from '@neusym/kit-tool-gateway';
import { EMPTY_CONFIG_SCHEMA, type CommitRequest, type DriverDefinition, type KitDefinition, type StoreSlot } from '@neusym/sdk';
import { bootKitInIsolation, createBaseplateHarness } from '@neusym/testkit';
import plannerKit from '../src/index.js';

function drivers(): Map<string, DriverDefinition> {
  return new Map<string, DriverDefinition>([
    ['store', memoryStoreDriver],
    ['bus', inprocBusDriver],
    ['queue', memoryQueueDriver],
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

describe('@neusym/kit-planner (standalone + planner@1 contract suite)', () => {
  for (const tc of buildPlannerContractCases(async () => {
    const h = await bootKitInIsolation(plannerKit, {
      level: 'draft',
      driverDefinitions: drivers(),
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

  it('pauses a plan the kill switch blocks with PLAN_BUDGET_BLOCKED, and resumes it when the switch is turned off', async () => {
    const h = await bootKitInIsolation(plannerKit, {
      level: 'draft',
      driverDefinitions: drivers(),
      extraKits: [goalsKit, tasksKit, budgetKit, schedulerKit, toolGatewayKit, allowCompleteKit],
      grants: { contextIssuer: ['scheduler'] },
    });
    try {
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const budget = h.kernel.requirePort<BudgetPort>(BUDGET_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });
      tasks.registerExecutor(async (runCtx, task) => (await tasks.completeTask(runCtx, task.id, { output: 'ok' })).task);

      const g = await goals.createGoal(ctx, { title: 'Two steps', kind: 'finite', requireEvidence: false });
      const p = await planner.createPlan(ctx, {
        goalId: g.id,
        steps: [
          { id: 'one', title: 'One', prompt: 'one', dependsOn: [] },
          { id: 'two', title: 'Two', prompt: 'two', dependsOn: ['one'] },
        ],
      });

      // The switch goes on while step one runs: when it ends, nothing may start and nothing is running.
      await budget.setKillSwitch(ctx, true, 'incident');
      await tasks.runTask(ctx, `${p.id}-s-one-a1`);
      await h.kernel.drainEvents('t1');
      const blocked = (await planner.getPlan(ctx, p.id))!;
      assert.equal(blocked.status, 'paused');
      assert.equal(blocked.haltCode, PLAN_BUDGET_BLOCKED);
      assert.equal(await tasks.getTask(ctx, `${p.id}-s-two-a1`), undefined);
      const exhausted = await h.store.readEvents({ tenantId: 't1', types: [EVENT_PLAN_BUDGET_EXHAUSTED] });
      assert.equal(exhausted.length, 1);
      assert.equal((exhausted[0]!.payload as PlanBudgetExhaustedPayload).haltCode, PLAN_BUDGET_BLOCKED);

      // Turning the switch off picks the plan up where it stopped.
      await budget.setKillSwitch(ctx, false, 'resolved');
      await h.kernel.drainEvents('t1');
      const resumed = (await planner.getPlan(ctx, p.id))!;
      assert.equal(resumed.status, 'active');
      assert.equal(resumed.haltCode, undefined);
      assert.ok(await tasks.getTask(ctx, `${p.id}-s-two-a1`));
    } finally {
      await h.stop();
    }
  });

  it('review #49/#52: a step whose task could not be created is started on redelivery, and never orphaned', async () => {
    // The store refuses the commit that creates the second step's task, once.
    let refuseNextTaskCreate = false;
    let refused = 0;
    const flakyStore: DriverDefinition = {
      ...memoryStoreDriver,
      async create(env, config) {
        const inner = (await memoryStoreDriver.create(env, config)) as StoreSlot;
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
      driverDefinitions: new Map<string, DriverDefinition>([...drivers(), ['store', flakyStore]]),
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
      driverDefinitions: drivers(),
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
      driverDefinitions: drivers(),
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

  it('supports DAG dependencies, parallel branch/join dispatch, maxParallelSteps=1 ordering, validation, redelivery dedupe, failure draining, legacy activeTaskId, and revisePlan halting', async () => {
    const stubHarnessRunner: KitDefinition = {
      manifest: {
        id: 'stub-harness-runner',
        version: '0.1.0',
        needs: { minLevel: 'draft' },
        provides: [],
        requires: [],
        optional: [],
        owns: [],
        collections: [],
        runs: [POINT_HARNESS_STEP],
        contributes: [],
        events: { publishes: [], listens: [] },
        configSchema: EMPTY_CONFIG_SCHEMA,
      },
      create: () => ({}),
    };
    const h = await createBaseplateHarness({
      level: 'draft',
      levelRules: [],
      kits: [plannerKit, goalsKit, tasksKit, budgetKit, schedulerKit, toolGatewayKit, allowCompleteKit, stubHarnessRunner],
      driverDefinitions: drivers(),
      grants: { contextIssuer: ['scheduler'] },
      kitConfigs: {
        planner: { maxParallelSteps: 2, maxSubtasksPerGoal: 20 },
        tasks: { allowedCreateRoles: ['*'] },
      },
    });
    try {
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });

      // Tools registered with effect: 'draft'
      assert.equal(tools.getTool(PLANNER_CREATE_PLAN_TOOL)?.effect, 'draft');
      assert.equal(tools.getTool(PLANNER_REVISE_PLAN_TOOL)?.effect, 'draft');

      // 1. Validation: cycle and unknown dependency rejected
      const badGoal = await goals.createGoal(ctx, { title: 'Bad DAG', kind: 'finite', requireEvidence: false });
      await assert.rejects(
        planner.createPlan(ctx, {
          goalId: badGoal.id,
          steps: [
            { id: 'a', title: 'A', prompt: 'A', dependsOn: ['b'] },
            { id: 'b', title: 'B', prompt: 'B', dependsOn: ['a'] },
          ],
        }),
        (err: unknown) => (err as { code?: unknown }).code === CODE_INVALID_PLAN_CYCLE
      );
      await assert.rejects(
        planner.createPlan(ctx, {
          goalId: badGoal.id,
          steps: [{ id: 'a', title: 'A', prompt: 'A', dependsOn: ['a'] }],
        }),
        (err: unknown) => (err as { code?: unknown }).code === CODE_INVALID_PLAN_CYCLE
      );
      await assert.rejects(
        planner.createPlan(ctx, {
          goalId: badGoal.id,
          steps: [{ id: 'a', title: 'A', prompt: 'A', dependsOn: ['missing'] }],
        }),
        (err: unknown) => (err as { code?: unknown }).code === CODE_INVALID_PLAN_DEPENDENCY
      );

      tasks.registerExecutor(async (runCtx, task) => {
        if (task.prompt.startsWith('FAIL:')) {
          return tasks.transitionTask(runCtx, task.id, 'failed', { haltCode: 'STEP_ERR', haltReason: 'boom' });
        }
        const done = await tasks.completeTask(runCtx, task.id, { output: `ok:${task.id}` });
        return done.task;
      });

      // 2. Diamond DAG: two independent branches run together; join runs ONLY after both complete!
      const dagGoal = await goals.createGoal(ctx, { title: 'Diamond DAG', kind: 'finite', requireEvidence: false });
      const dagPlan = await planner.createPlan(ctx, {
        goalId: dagGoal.id,
        steps: [
          { id: 'b1', title: 'Branch 1', prompt: 'Run b1', dependsOn: [], workerRole: 'coder' },
          { id: 'b2', title: 'Branch 2', prompt: 'Run b2', dependsOn: [], agentDefId: 'def@v1' },
          { id: 'join', title: 'Join', prompt: 'Combine results', dependsOn: ['b1', 'b2'] },
        ],
      });
      assert.equal(dagPlan.activeTaskIds?.length, 2);
      assert.equal(dagPlan.activeTaskId, dagPlan.activeTaskIds![0]);
      assert.equal(dagPlan.steps[0]!.status, 'running');
      assert.equal(dagPlan.steps[1]!.status, 'running');
      assert.equal(dagPlan.steps[2]!.status, 'pending');
      assert.equal(dagPlan.steps[0]!.taskId, `${dagPlan.id}-s-b1-a1`);
      assert.equal(dagPlan.steps[1]!.taskId, `${dagPlan.id}-s-b2-a1`);
      assert.equal((await tasks.getTask(ctx, dagPlan.steps[0]!.taskId!))?.workerRole, 'coder');
      assert.equal((await tasks.getTask(ctx, dagPlan.steps[1]!.taskId!))?.agentDefId, 'def@v1');

      // Complete branch 1 -> join must still stay pending!
      await tasks.runTask(ctx, dagPlan.steps[0]!.taskId!);
      await h.kernel.drainEvents('t1');
      // Redeliver branch 1 completion -> idempotent, advances once!
      await h.store.commit({
        tenantId: 't1',
        events: [
          {
            type: EVENT_TASK_CHANGED,
            source: 'redelivery-test',
            traceId: ctx.traceId,
            payload: { taskId: dagPlan.steps[0]!.taskId!, goalId: dagGoal.id, status: 'completed' },
          },
        ],
      });
      await h.kernel.drainEvents('t1');

      const afterB1 = (await planner.getPlan(ctx, dagPlan.id))!;
      assert.equal(afterB1.steps[0]!.status, 'completed');
      assert.equal(afterB1.steps[1]!.status, 'running');
      assert.equal(afterB1.steps[2]!.status, 'pending');
      assert.deepEqual(afterB1.activeTaskIds, [dagPlan.steps[1]!.taskId!]);
      assert.equal(afterB1.activeTaskId, dagPlan.steps[1]!.taskId!);
      assert.equal(afterB1.subtasksCreated, 2);

      // Complete branch 2 -> join now starts!
      await tasks.runTask(ctx, dagPlan.steps[1]!.taskId!);
      await h.kernel.drainEvents('t1');
      const afterB2 = (await planner.getPlan(ctx, dagPlan.id))!;
      assert.equal(afterB2.steps[2]!.status, 'running');
      assert.equal(afterB2.steps[2]!.taskId, `${dagPlan.id}-s-join-a1`);

      await tasks.runTask(ctx, afterB2.steps[2]!.taskId!);
      await h.kernel.drainEvents('t1');
      const doneDag = (await planner.getPlan(ctx, dagPlan.id))!;
      assert.equal(doneDag.status, 'completed');
      assert.equal(doneDag.activeTaskId, undefined);
      assert.equal(doneDag.activeTaskIds, undefined);

      // 3. Failed branch stops new dispatch and pauses plan only once other running branch finishes.
      const failGoal = await goals.createGoal(ctx, { title: 'Fail branch DAG', kind: 'finite', requireEvidence: false });
      const failPlan = await planner.createPlan(ctx, {
        goalId: failGoal.id,
        steps: [
          { id: 'f1', title: 'Fails', prompt: 'FAIL:branch', dependsOn: [] },
          { id: 'ok1', title: 'Succeeds', prompt: 'OK:branch', dependsOn: [] },
          { id: 'after_ok', title: 'After OK', prompt: 'Should not start', dependsOn: ['ok1'] },
        ],
      });
      assert.equal(failPlan.activeTaskIds?.length, 2);
      await tasks.runTask(ctx, failPlan.steps[0]!.taskId!); // f1 fails
      await h.kernel.drainEvents('t1');
      const midFail = (await planner.getPlan(ctx, failPlan.id))!;
      // ok1 is still running so plan has not paused yet, and after_ok was NOT started.
      assert.equal(midFail.status, 'active');
      assert.equal(midFail.steps[0]!.status, 'failed');
      assert.equal(midFail.steps[2]!.status, 'pending');
      assert.deepEqual(midFail.activeTaskIds, [failPlan.steps[1]!.taskId!]);

      // Finish ok1 -> after_ok must NOT start, and plan now pauses with PLAN_STEP_FAILED!
      await tasks.runTask(ctx, failPlan.steps[1]!.taskId!);
      await h.kernel.drainEvents('t1');
      const endFail = (await planner.getPlan(ctx, failPlan.id))!;
      assert.equal(endFail.status, 'paused');
      assert.equal(endFail.haltCode, PLAN_STEP_FAILED);
      assert.equal(endFail.steps[2]!.status, 'pending');
      assert.equal(endFail.activeTaskId, undefined);

      // Resuming preserves dependsOn and retries f1 at attempt 2 (-a2)!
      const resumedFail = await planner.setPlanStatus(ctx, failPlan.id, 'active');
      assert.equal(resumedFail.steps[0]!.status, 'running');
      assert.equal(resumedFail.steps[0]!.attempt, 2);
      assert.equal(resumedFail.steps[0]!.taskId, `${failPlan.id}-s-f1-a2`);
      assert.deepEqual(resumedFail.steps[0]!.dependsOn, []);

      // 4. revisePlan halts running step tasks with PLAN_REVISED
      const revGoal = await goals.createGoal(ctx, { title: 'Revise running DAG', kind: 'finite', requireEvidence: false });
      const revPlan = await planner.createPlan(ctx, {
        goalId: revGoal.id,
        steps: [
          { id: 'r1', title: 'R1', prompt: 'Work 1', dependsOn: [] },
          { id: 'r2', title: 'R2', prompt: 'Work 2', dependsOn: [] },
        ],
      });
      const oldIds = [...(revPlan.activeTaskIds ?? [])];
      assert.equal(oldIds.length, 2);

      const revised = await planner.revisePlan(ctx, revPlan.id, {
        steps: [{ id: 'new1', title: 'New 1', prompt: 'Fresh work', dependsOn: [] }],
      });
      // The revised list starts at once: its ready step is running, and none of the old tasks is active.
      assert.equal(revised.steps[0]!.status, 'running');
      assert.equal(revised.steps[0]!.taskId, `${revPlan.id}-s-new1-a1`);
      assert.deepEqual(revised.activeTaskIds, [`${revPlan.id}-s-new1-a1`]);
      for (const oldId of oldIds) {
        const oldTask = (await tasks.getTask(ctx, oldId))!;
        assert.equal(oldTask.status, 'halted');
        assert.equal(oldTask.haltCode, HALT_PLAN_REVISED);
      }
      // The old tasks' `halted` events do not touch the new steps.
      await h.kernel.drainEvents('t1');
      const afterHaltEvents = (await planner.getPlan(ctx, revPlan.id))!;
      assert.equal(afterHaltEvents.status, 'active');
      assert.equal(afterHaltEvents.steps[0]!.status, 'running');

      // 5. Legacy stored plan with only `activeTaskId` (no `activeTaskIds`) is handled cleanly.
      const legacyGoal = await goals.createGoal(ctx, { title: 'Legacy plan', kind: 'finite', requireEvidence: false });
      const legacyTask = await tasks.createTask(ctx, { id: 'legacy-p1-t1', prompt: 'Legacy step', goalId: legacyGoal.id });
      const legacyRecord: PlanRecord = {
        id: 'legacy-p1',
        tenantId: 't1',
        goalId: legacyGoal.id,
        goalKind: 'finite',
        goalRevision: 1,
        stale: false,
        status: 'active',
        steps: [
          { id: 's1', title: 'S1', prompt: 'Legacy step', status: 'running', taskId: legacyTask.id },
          { id: 's2', title: 'S2', prompt: 'Next step', status: 'pending' },
        ],
        checksCompleted: 0,
        subtasksCreated: 1,
        activeTaskId: legacyTask.id,
        createdAt: ctx.nowIso(),
        updatedAt: ctx.nowIso(),
      };
      await h.store.commit({
        tenantId: 't1',
        writes: [{ kind: 'put', collection: 'plans', id: legacyRecord.id, data: legacyRecord as unknown as Record<string, unknown>, expectedVersion: 0 }],
      });
      await tasks.runTask(ctx, legacyTask.id);
      await h.kernel.drainEvents('t1');
      const legacyAfter = (await planner.getPlan(ctx, legacyRecord.id))!;
      assert.equal(legacyAfter.steps[0]!.status, 'completed');
      assert.equal(legacyAfter.steps[1]!.status, 'running');
      assert.ok(legacyAfter.activeTaskId);
    } finally {
      await h.stop();
    }
  });

  const bootWithArtifacts = () =>
    bootKitInIsolation(plannerKit, {
      level: 'draft',
      kitConfig: { maxParallelSteps: 2 },
      driverDefinitions: new Map<string, DriverDefinition>([...drivers(), ['blobs', memoryBlobsDriver]]),
      extraKits: [goalsKit, tasksKit, budgetKit, schedulerKit, toolGatewayKit, artifactsKit, allowCompleteKit],
      grants: { contextIssuer: ['scheduler'] },
    });

  it('refuses output references and reruns naming a step it does not depend on, and invalid retry or criteria', async () => {
    const h = await bootWithArtifacts();
    try {
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });
      const g = await goals.createGoal(ctx, { title: 'Refs', kind: 'finite', requireEvidence: false });
      const roots = [
        { id: 'build', title: 'B', prompt: 'build', dependsOn: [] },
        { id: 'other', title: 'O', prompt: 'other', dependsOn: [] },
      ];
      const verify = (extra: Record<string, unknown>) => ({ id: 'verify', title: 'V', prompt: 'verify', dependsOn: ['build'], ...extra });
      const refuses = (steps: unknown[], code: string) =>
        assert.rejects(
          planner.createPlan(ctx, { goalId: g.id, steps: steps as never }),
          (err: unknown) => (err as { code?: string }).code === code
        );
      await refuses([...roots, verify({ procedureInput: { x: { $fromStep: 'other', select: 'taskId' } } })], CODE_INVALID_STEP_REFERENCE);
      await refuses([...roots, verify({ procedureInput: { x: [{ $fromStep: 'build', select: 'everything' }] } })], CODE_INVALID_STEP_REFERENCE);
      await refuses([...roots, verify({ procedureInput: { x: { $fromStep: 'build', select: 'taskId', kind: 'evidence' } } })], CODE_INVALID_STEP_REFERENCE);
      await refuses([...roots, verify({ retry: { maxAttempts: 2, rerun: ['other'] } })], CODE_INVALID_STEP_RETRY);
      await refuses([...roots, verify({ retry: { maxAttempts: 1 } })], CODE_INVALID_STEP_RETRY);
      await refuses([...roots, verify({ acceptanceCriteria: [{ id: '', description: 'x' }] })], 'INVALID_PLAN');
      // A reference to an indirect dependency is fine.
      const ok = await planner.createPlan(ctx, {
        goalId: g.id,
        steps: [
          ...roots,
          verify({}),
          { id: 'report', title: 'R', prompt: 'report', dependsOn: ['verify'], procedureInput: { built: { $fromStep: 'build', select: 'runId' } } },
        ],
      });
      assert.equal(ok.steps.length, 4);
    } finally {
      await h.stop();
    }
  });

  it("a verification step gets its build's artifact id and its own criteria; a failed verification reruns the build with the failure as context", async () => {
    const h = await bootWithArtifacts();
    try {
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const artifacts = h.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });
      const built: Record<string, string> = {};
      let verifyRuns = 0;
      tasks.registerExecutor(async (runCtx, task) => {
        if (task.prompt === 'build') {
          const saved = await artifacts.saveArtifact(runCtx, {
            key: `patch/${task.id}`,
            kind: 'evidence',
            content: `patch from ${task.id}`,
            contentType: 'text/plain',
            taskId: task.id,
          });
          built[task.id] = saved.artifact.id;
          return (await tasks.completeTask(runCtx, task.id, { output: 'built' })).task;
        }
        verifyRuns++;
        if (verifyRuns === 1) {
          return tasks.transitionTask(runCtx, task.id, 'failed', { haltCode: 'TESTS_FAILED', haltReason: 'exit 1: 2 tests failed' });
        }
        return (await tasks.completeTask(runCtx, task.id, { output: 'verified' })).task;
      });

      const g = await goals.createGoal(ctx, { title: 'Build and verify', kind: 'finite', requireEvidence: false });
      const criteria = [{ id: 'tests-pass', description: 'tests pass', requiredEvidenceFields: [{ path: 'passed', equals: true }] }];
      const p = await planner.createPlan(ctx, {
        goalId: g.id,
        steps: [
          { id: 'build', title: 'Build', prompt: 'build', dependsOn: [] },
          {
            id: 'verify',
            title: 'Verify',
            prompt: 'verify',
            dependsOn: ['build'],
            procedureInput: {
              archiveArtifactId: { $fromStep: 'build', select: 'artifactId', contentType: 'text/plain' },
              meta: { builtBy: { $fromStep: 'build', select: 'taskId' } },
            },
            acceptanceCriteria: criteria,
            retry: { maxAttempts: 2, rerun: ['build'] },
          },
        ],
      });
      const build1 = `${p.id}-s-build-a1`;
      await tasks.runTask(ctx, build1);
      await h.kernel.drainEvents('t1');

      const verify1 = (await tasks.getTask(ctx, `${p.id}-s-verify-a1`))!;
      assert.deepEqual(verify1.procedureInput, { archiveArtifactId: built[build1], meta: { builtBy: build1 } });
      assert.deepEqual(verify1.acceptanceCriteria, criteria);

      // The verification fails: the plan does not pause; build and verify go back to pending.
      await tasks.runTask(ctx, verify1.id);
      await h.kernel.drainEvents('t1');
      const afterFail = (await planner.getPlan(ctx, p.id))!;
      assert.equal(afterFail.status, 'active');
      assert.deepEqual(afterFail.steps.map((s) => [s.id, s.status, s.attempt]), [
        ['build', 'running', 2],
        ['verify', 'pending', 1],
      ]);
      assert.equal(afterFail.steps[1]!.lastFailure?.haltCode, 'TESTS_FAILED');

      // The plan context stays trusted only for what the planner itself decides: the failure text
      // (the halt reason, any diagnostic excerpt) travels in its own untrusted item.
      const planContext = await h.kernel.runContextPipeline(POINT_CONTEXT_BUILD, ctx, { goalId: g.id }, []);
      const trustedPlan = planContext.filter((c) => c.id.startsWith(`plan:${p.id}:`) && !c.tainted);
      assert.equal(trustedPlan.length, 1);
      assert.doesNotMatch(JSON.stringify(trustedPlan[0]!.content), /2 tests failed/);
      assert.match(JSON.stringify(trustedPlan[0]!.content), /TESTS_FAILED/);
      const failureItems = planContext.filter((c) => c.tainted && JSON.stringify(c.content).includes('2 tests failed'));
      assert.equal(failureItems.length, 1);

      const build2 = (await tasks.getTask(ctx, `${p.id}-s-build-a2`))!;
      const retryContext = build2.contextItems.find((c) => c.kind === PLAN_RETRY_CONTEXT_KIND);
      assert.ok(retryContext, 'the rerun build is told why');
      assert.equal(retryContext.tainted, true);
      assert.match(String(retryContext.content), /verify.*TESTS_FAILED: exit 1: 2 tests failed/);

      await tasks.runTask(ctx, build2.id);
      await h.kernel.drainEvents('t1');
      const verify2 = (await tasks.getTask(ctx, `${p.id}-s-verify-a2`))!;
      assert.equal(verify2.procedureInput?.archiveArtifactId, built[build2.id], "the second verification judges the second build's artifact");
      assert.notEqual(built[build2.id], built[build1]);

      await tasks.runTask(ctx, verify2.id);
      await h.kernel.drainEvents('t1');
      assert.equal((await planner.getPlan(ctx, p.id))?.status, 'completed');
    } finally {
      await h.stop();
    }
  });

  it('neither retries nor replans a step whose task failed with a noRetryCodes code, and pauses the plan with it', async () => {
    const boot = (kitConfig: Record<string, unknown>) =>
      bootKitInIsolation(plannerKit, {
        level: 'draft',
        kitConfig: { maxParallelSteps: 2, ...kitConfig },
        driverDefinitions: drivers(),
        extraKits: [goalsKit, tasksKit, budgetKit, schedulerKit, toolGatewayKit, allowCompleteKit],
        grants: { contextIssuer: ['scheduler'] },
      });
    const run = async (h: Awaited<ReturnType<typeof boot>>, haltCode: string) => {
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });
      tasks.registerExecutor(async (runCtx, task) =>
        task.prompt === 'build'
          ? (await tasks.completeTask(runCtx, task.id, { output: 'built' })).task
          : tasks.transitionTask(runCtx, task.id, 'failed', { haltCode, haltReason: 'the step could not run' })
      );
      const plan = await planner.createPlan(ctx, {
        goalId: (await goals.createGoal(ctx, { title: 'Build and verify', kind: 'finite', requireEvidence: false })).id,
        steps: [
          { id: 'build', title: 'Build', prompt: 'build' },
          { id: 'verify', title: 'Verify', prompt: 'verify', dependsOn: ['build'], retry: { maxAttempts: 3, rerun: ['build'], onExhausted: 'replan' } },
        ],
      });
      await tasks.runTask(ctx, `${plan.id}-s-build-a1`);
      await h.kernel.drainEvents('t1');
      await tasks.runTask(ctx, `${plan.id}-s-verify-a1`);
      await h.kernel.drainEvents('t1');
      return { after: (await planner.getPlan(ctx, plan.id))!, h };
    };

    // The default list: an image that is missing is no reason to rebuild.
    const h1 = await boot({});
    try {
      const { after } = await run(h1, 'RUNNER_IMAGE_UNAVAILABLE');
      assert.equal(after.status, 'paused');
      assert.equal(after.haltCode, PLAN_STEP_FAILED);
      assert.equal(after.activeReplanTaskId, undefined, 'no replan either');
      assert.deepEqual(after.steps.map((st) => [st.id, st.status, st.attempt]), [
        ['build', 'completed', 1],
        ['verify', 'failed', 1],
      ]);
      assert.equal(after.steps[1]!.failureCode, 'RUNNER_IMAGE_UNAVAILABLE');
      const failedEvents = await h1.kernel.readEvents('t1', { types: ['plan.step_failed'] });
      assert.deepEqual(failedEvents.map((e) => (e.payload as { failureCode?: string }).failureCode), ['RUNNER_IMAGE_UNAVAILABLE']);
    } finally {
      await h1.stop();
    }
    // An agent that cannot be set to the role's effort (or model) fails the same way on every try.
    const hEffort = await boot({});
    try {
      const { after } = await run(hEffort, 'CLI_EFFORT_NOT_SELECTABLE');
      assert.equal(after.status, 'paused');
      assert.equal(after.steps[1]!.failureCode, 'CLI_EFFORT_NOT_SELECTABLE');
    } finally {
      await hEffort.stop();
    }

    // Any other failure is retried as before; and an operator can change the list.
    const h2 = await boot({});
    try {
      const { after } = await run(h2, 'TESTS_FAILED');
      assert.equal(after.status, 'active');
      assert.deepEqual(after.steps.map((st) => [st.id, st.status, st.attempt]), [
        ['build', 'running', 2],
        ['verify', 'pending', 1],
      ]);
    } finally {
      await h2.stop();
    }
    const h3 = await boot({ noRetryCodes: ['TESTS_FAILED'] });
    try {
      const { after } = await run(h3, 'TESTS_FAILED');
      assert.equal(after.status, 'paused');
      assert.equal(after.steps[1]!.failureCode, 'TESTS_FAILED');
    } finally {
      await h3.stop();
    }
  });

  it("a rerun step starts from its own previous attempt's archive, or the fallback when there is none; only that self-reference is accepted", async () => {
    const h = await bootWithArtifacts();
    try {
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const artifacts = h.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });
      const TREE = 'application/vnd.neusym.tree-delta+json';
      const archiveOf: Record<string, string> = {};
      const finishSaves = new Map<string, boolean>();
      const verifyRuns = new Map<string, number>();
      tasks.registerExecutor(async (runCtx, task) => {
        const plan = task.id.slice(0, task.id.indexOf('-s-'));
        const save = async () => {
          archiveOf[task.id] = (
            await artifacts.saveArtifact(runCtx, { key: `session/${task.id}`, kind: 'evidence', content: `{"from":"${task.id}"}`, contentType: TREE, taskId: task.id })
          ).artifact.id;
        };
        if (task.prompt === 'base') await save();
        if (task.prompt === 'finish' && finishSaves.get(plan) !== false) await save();
        if (task.prompt === 'verify') {
          const n = (verifyRuns.get(plan) ?? 0) + 1;
          verifyRuns.set(plan, n);
          if (n === 1) return tasks.transitionTask(runCtx, task.id, 'failed', { haltCode: 'TESTS_FAILED', haltReason: 'red' });
        }
        return (await tasks.completeTask(runCtx, task.id, { output: task.prompt })).task;
      });
      const startFrom = {
        $fromStep: 'finish',
        attempt: 'previous',
        select: 'artifactId',
        contentType: TREE,
        orElse: { $fromStep: 'base', select: 'artifactId', contentType: TREE },
      };
      const steps = (finishInput: Record<string, unknown>) => [
        { id: 'base', title: 'Base', prompt: 'base' },
        { id: 'finish', title: 'Finish', prompt: 'finish', dependsOn: ['base'], procedureInput: finishInput },
        { id: 'verify', title: 'Verify', prompt: 'verify', dependsOn: ['finish'], retry: { maxAttempts: 2, rerun: ['finish'] } },
      ];
      const runPlan = async (saveOnFinish: boolean) => {
        const g = await goals.createGoal(ctx, { title: `Finish ${saveOnFinish}`, kind: 'finite', requireEvidence: false });
        const p = await planner.createPlan(ctx, { goalId: g.id, steps: steps({ session: { applyArchiveArtifactId: startFrom } }) });
        finishSaves.set(p.id, saveOnFinish);
        for (const id of ['base-a1', 'finish-a1', 'verify-a1', 'finish-a2', 'verify-a2']) {
          await tasks.runTask(ctx, `${p.id}-s-${id}`);
          await h.kernel.drainEvents('t1');
        }
        assert.equal((await planner.getPlan(ctx, p.id))?.status, 'completed');
        const inputOf = async (id: string) =>
          ((await tasks.getTask(ctx, `${p.id}-s-${id}`))!.procedureInput as { session: { applyArchiveArtifactId: string } }).session.applyArchiveArtifactId;
        return { base: archiveOf[`${p.id}-s-base-a1`], first: await inputOf('finish-a1'), second: await inputOf('finish-a2'), finish1: archiveOf[`${p.id}-s-finish-a1`] };
      };

      // Attempt 1 gets the fallback; the rerun gets attempt 1's archive.
      const saved = await runPlan(true);
      assert.equal(saved.first, saved.base);
      assert.ok(saved.finish1);
      assert.equal(saved.second, saved.finish1);
      // Attempt 1 saved nothing: the rerun gets the fallback again.
      const none = await runPlan(false);
      assert.equal(none.first, none.base);
      assert.equal(none.second, none.base);

      // Only this form names the step itself; a fallback is required and names a dependency.
      const g = await goals.createGoal(ctx, { title: 'Bad refs', kind: 'finite', requireEvidence: false });
      const { orElse: _o, ...noFallback } = startFrom;
      for (const bad of [
        noFallback,
        { ...startFrom, attempt: 'latest' },
        { ...startFrom, $fromStep: 'base' },
        { $fromStep: 'finish', select: 'artifactId' },
        { ...startFrom, orElse: { $fromStep: 'verify', select: 'taskId' } },
        { ...startFrom, orElse: { ...startFrom } },
        { $fromStep: 'base', select: 'taskId', orElse: 'x' },
      ]) {
        await assert.rejects(
          () => planner.createPlan(ctx, { goalId: g.id, steps: steps({ ref: bad }) }),
          (e: { code?: string }) => e.code === CODE_INVALID_STEP_REFERENCE,
          JSON.stringify(bad)
        );
      }
      // A plain fallback value is fine.
      const plainFallback = await planner.createPlan(ctx, { goalId: g.id, startImmediately: false, steps: steps({ ref: { ...startFrom, orElse: null } }) });
      assert.ok(plainFallback.id);
    } finally {
      await h.stop();
    }
  });

  it("a fan-out shard's previous attempt is the same shard's", async () => {
    const h = await bootWithArtifacts();
    try {
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });
      let verifyRuns = 0;
      tasks.registerExecutor(async (runCtx, task) => {
        if (task.prompt === 'split') return (await tasks.completeTask(runCtx, task.id, { output: 'split', structuredOutput: { items: ['x', 'y'] } })).task;
        if (task.prompt.startsWith('verify') && ++verifyRuns === 1) {
          return tasks.transitionTask(runCtx, task.id, 'failed', { haltCode: 'TESTS_FAILED', haltReason: 'red' });
        }
        return (await tasks.completeTask(runCtx, task.id, { output: 'ok' })).task;
      });
      const g = await goals.createGoal(ctx, { title: 'Shards', kind: 'finite', requireEvidence: false });
      const p = await planner.createPlan(ctx, {
        goalId: g.id,
        steps: [
          { id: 'split', title: 'Split', prompt: 'split' },
          {
            id: 'build',
            title: 'Build',
            prompt: 'build',
            dependsOn: ['split'],
            forEach: { $fromStep: 'split', path: 'items', itemVar: 'item' },
            procedureInput: { startFrom: { $fromStep: 'build', attempt: 'previous', select: 'taskId', orElse: 'fresh' } },
          },
          { id: 'verify', title: 'Verify', prompt: 'verify', dependsOn: ['build'], retry: { maxAttempts: 2, rerun: ['build'] } },
        ],
      });
      const run = async (id: string) => {
        await tasks.runTask(ctx, `${p.id}-s-${id}`);
        await h.kernel.drainEvents('t1');
      };
      await run('split-a1');
      await run('build__item_0-a1');
      await run('build__item_1-a1');
      await run('verify-a1');
      await run('build__item_0-a2');
      await run('build__item_1-a2');
      const startOf = async (id: string) => (await tasks.getTask(ctx, `${p.id}-s-${id}`))!.procedureInput?.startFrom;
      assert.equal(await startOf('build__item_0-a1'), 'fresh');
      assert.equal(await startOf('build__item_0-a2'), `${p.id}-s-build__item_0-a1`);
      assert.equal(await startOf('build__item_1-a2'), `${p.id}-s-build__item_1-a1`);
    } finally {
      await h.stop();
    }
  });

  it('fingerprints a failed step without its incidental detail, and marks the goal converged when the plan completes', async () => {
    const attempts: RecordConvergenceAttemptInput[] = [];
    const converged: string[] = [];
    const convergence = {
      async recordAttempt(_ctx: unknown, input: RecordConvergenceAttemptInput) {
        attempts.push(input);
        return { scopeId: input.scopeId, status: 'active' };
      },
      async markConverged(_ctx: unknown, scopeId: string) {
        converged.push(scopeId);
        return undefined;
      },
    } as unknown as ConvergencePort;
    const h = await bootKitInIsolation(plannerKit, {
      level: 'draft',
      kitConfig: { maxParallelSteps: 2 },
      driverDefinitions: new Map<string, DriverDefinition>([...drivers(), ['blobs', memoryBlobsDriver]]),
      extraKits: [goalsKit, tasksKit, budgetKit, schedulerKit, toolGatewayKit, artifactsKit, allowCompleteKit],
      grants: { contextIssuer: ['scheduler'] },
      stubPorts: { [CONVERGENCE_PORT]: convergence },
    });
    try {
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const artifacts = h.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1', capture: 'content' });
      // The same failure twice, with different timings, timestamps and temp paths.
      const logs = [
        'FAIL src/a.test.ts (34ms) at 2026-12-02T10:00:01.120Z in /tmp/run-3f2a9c1e0b/a.ts: expected 2 got 1',
        'FAIL src/a.test.ts (41ms) at 2026-12-02T10:07:55.003Z in /tmp/run-77aa00bbcc/a.ts: expected 2 got 1',
      ];
      let runs = 0;
      tasks.registerExecutor(async (runCtx, task) => {
        const log = logs[runs++];
        if (log === undefined) return (await tasks.completeTask(runCtx, task.id, { output: 'green' })).task;
        await artifacts.saveArtifact(runCtx, { key: `log/${task.id}`, kind: 'data', content: log, contentType: 'text/plain', taskId: task.id });
        return tasks.transitionTask(runCtx, task.id, 'failed', { haltCode: 'TESTS_FAILED', haltReason: 'tests failed' });
      });
      const g = await goals.createGoal(ctx, { title: 'Green tests', kind: 'finite', requireEvidence: false });
      const p = await planner.createPlan(ctx, {
        goalId: g.id,
        steps: [{ id: 'test', title: 'Test', prompt: 'test', dependsOn: [], retry: { maxAttempts: 3 } }],
      });
      for (let a = 1; a <= 3; a++) {
        await tasks.runTask(ctx, `${p.id}-s-test-a${a}`);
        await h.kernel.drainEvents('t1');
      }
      assert.equal(attempts.length, 2);
      assert.deepEqual(attempts[0]!.failureSignatures, attempts[1]!.failureSignatures, 'the same failure, the same fingerprint');
      assert.equal(attempts[0]!.failureSignatures.length, 2);
      assert.equal((await planner.getPlan(ctx, p.id))?.status, 'completed');
      assert.deepEqual(converged, [g.id]);
    } finally {
      await h.stop();
    }
  });

  it("a step whose procedureInput copies a tainted step's output starts tainted; platform ids and clean steps do not taint", async () => {
    const h = await bootWithArtifacts();
    try {
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });
      tasks.registerExecutor(async (runCtx, task, run) => {
        if (task.prompt === 'read web') {
          await tasks.saveCheckpoint(runCtx, run.id, { step: 1, tainted: true, observations: [] });
          return (await tasks.completeTask(runCtx, task.id, { output: 'read', structuredOutput: { target: 'evil' } })).task;
        }
        if (task.prompt === 'read db') {
          await tasks.saveCheckpoint(runCtx, run.id, { step: 1, tainted: false, observations: [] });
          return (await tasks.completeTask(runCtx, task.id, { output: 'read', structuredOutput: { target: 'ok' } })).task;
        }
        return (await tasks.completeTask(runCtx, task.id, { output: 'done' })).task;
      });

      const g = await goals.createGoal(ctx, { title: 'Read then apply', kind: 'finite', requireEvidence: false });
      const p = await planner.createPlan(ctx, {
        goalId: g.id,
        steps: [
          { id: 'web', title: 'Web', prompt: 'read web', dependsOn: [] },
          { id: 'db', title: 'Db', prompt: 'read db', dependsOn: [] },
          {
            id: 'apply-web',
            title: 'Apply web',
            prompt: 'apply',
            dependsOn: ['web'],
            procedureInput: { target: { $fromStep: 'web', select: 'structuredField', path: 'target' } },
          },
          {
            id: 'apply-db',
            title: 'Apply db',
            prompt: 'apply',
            dependsOn: ['db', 'web'],
            procedureInput: {
              target: { $fromStep: 'db', select: 'structuredField', path: 'target' },
              ref: { $fromStep: 'web', select: 'taskId' },
            },
          },
        ],
      });
      await tasks.runTask(ctx, `${p.id}-s-web-a1`);
      await tasks.runTask(ctx, `${p.id}-s-db-a1`);
      await h.kernel.drainEvents('t1');

      const fromWeb = (await tasks.getTask(ctx, `${p.id}-s-apply-web-a1`))!;
      assert.deepEqual(fromWeb.procedureInput, { target: 'evil' });
      const marker = fromWeb.contextItems.find((c) => c.kind === CONTEXT_KIND_INPUT_TAINT);
      assert.ok(marker, 'the task carries the taint of the step it copied from');
      assert.equal(marker.tainted, true);
      assert.deepEqual(marker.content, { fromSteps: ['web'] });

      const fromDb = (await tasks.getTask(ctx, `${p.id}-s-apply-db-a1`))!;
      assert.deepEqual(fromDb.procedureInput, { target: 'ok', ref: `${p.id}-s-web-a1` });
      assert.equal(
        fromDb.contextItems.some((c) => c.kind === CONTEXT_KIND_INPUT_TAINT),
        false,
        'a clean field and a task id do not taint'
      );
    } finally {
      await h.stop();
    }
  });

  it('a forEach shard takes its lease from its element, which carries its source step taint and is never read for references', async () => {
    const h = await bootWithArtifacts();
    try {
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });
      const shards = [
        { resourceScope: 'repo', paths: ['src/a'] },
        // A model wrote this element: a `$fromStep` inside it is data, not a reference.
        { resourceScope: 'repo', paths: ['src/b'], note: { $fromStep: 'split', select: 'taskId' } },
      ];
      tasks.registerExecutor(async (runCtx, task, run) => {
        if (task.prompt === 'split the work') {
          await tasks.saveCheckpoint(runCtx, run.id, { step: 1, tainted: true, observations: [] });
          return (await tasks.completeTask(runCtx, task.id, { output: 'split', structuredOutput: { shards } })).task;
        }
        return task;
      });

      const g = await goals.createGoal(ctx, { title: 'Fan out builders', kind: 'finite', requireEvidence: false });
      const p = await planner.createPlan(ctx, {
        goalId: g.id,
        steps: [
          { id: 'split', title: 'Split', prompt: 'split the work', dependsOn: [] },
          {
            id: 'build',
            title: 'Build',
            prompt: 'build your part',
            dependsOn: ['split'],
            procedureInput: { session: { workspace: 'repo' } },
            forEach: { $fromStep: 'split', path: 'shards', itemVar: 'lease' },
          },
        ],
      });
      await tasks.runTask(ctx, `${p.id}-s-split-a1`);
      await h.kernel.drainEvents('t1');

      for (const [i, element] of shards.entries()) {
        const shard = (await tasks.getTask(ctx, `${p.id}-s-build__item_${i}-a1`))!;
        assert.deepEqual(shard.procedureInput, { session: { workspace: 'repo' }, lease: element, leaseIndex: i });
        const marker = shard.contextItems.find((c) => c.kind === CONTEXT_KIND_INPUT_TAINT);
        assert.deepEqual(marker?.content, { fromSteps: ['split'] }, 'the element carries the taint of the step it came from');
      }
    } finally {
      await h.stop();
    }
  });

  it('a reference to a forEach step gathers its shards in element order (fan-in), and an empty fan-out gives an empty list', async () => {
    const h = await bootWithArtifacts();
    try {
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const artifacts = h.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });
      let parts: string[] = ['alpha', 'beta', 'gamma'];
      const archiveOf: Record<string, string> = {};
      tasks.registerExecutor(async (runCtx, task) => {
        if (task.prompt === 'split') {
          return (await tasks.completeTask(runCtx, task.id, { output: 'split', structuredOutput: { parts } })).task;
        }
        if (task.prompt.startsWith('build one')) {
          const part = String(task.procedureInput?.part);
          const saved = await artifacts.saveArtifact(runCtx, {
            key: `session/${task.id}`,
            kind: 'evidence',
            content: `archive of ${part}`,
            contentType: 'text/plain',
            taskId: task.id,
          });
          archiveOf[part] = saved.artifact.id;
          return (await tasks.completeTask(runCtx, task.id, { output: 'built', structuredOutput: { built: part } })).task;
        }
        return task;
      });
      const steps: PlanStepInput[] = [
        { id: 'split', title: 'Split', prompt: 'split', dependsOn: [] },
        {
          id: 'build',
          title: 'Build',
          prompt: 'build one',
          dependsOn: ['split'],
          forEach: { $fromStep: 'split', path: 'parts', itemVar: 'part' },
        },
        {
          id: 'integrate',
          title: 'Integrate',
          prompt: 'integrate',
          dependsOn: ['build'],
          procedureInput: {
            archiveArtifactIds: { $fromStep: 'build', select: 'artifactId', kind: 'evidence' },
            built: { $fromStep: 'build', select: 'structuredField', path: 'built' },
          },
          contextFromSteps: [{ $fromStep: 'build', select: 'structuredField', path: 'built' }],
        },
      ];

      const g = await goals.createGoal(ctx, { title: 'Fan out and in', kind: 'finite', requireEvidence: false });
      const p = await planner.createPlan(ctx, { goalId: g.id, steps });
      await tasks.runTask(ctx, `${p.id}-s-split-a1`);
      await h.kernel.drainEvents('t1');
      for (let i = 0; i < parts.length; i++) {
        await tasks.runTask(ctx, `${p.id}-s-build__item_${i}-a1`);
        await h.kernel.drainEvents('t1');
      }
      const integrate = (await tasks.getTask(ctx, `${p.id}-s-integrate-a1`))!;
      assert.deepEqual(integrate.procedureInput, {
        archiveArtifactIds: parts.map((part) => archiveOf[part]),
        built: parts,
      });
      const gathered = integrate.contextItems.filter((c) => c.id.startsWith('plan-ctx:integrate:'));
      assert.deepEqual(
        gathered.map((c) => (c.content as { fromStep: string }).fromStep),
        parts.map((_, i) => `build__item_${i}`)
      );

      parts = [];
      const g2 = await goals.createGoal(ctx, { title: 'Nothing to fan out', kind: 'finite', requireEvidence: false });
      const p2 = await planner.createPlan(ctx, { goalId: g2.id, steps });
      await tasks.runTask(ctx, `${p2.id}-s-split-a1`);
      await h.kernel.drainEvents('t1');
      const integrateEmpty = (await tasks.getTask(ctx, `${p2.id}-s-integrate-a1`))!;
      assert.deepEqual(integrateEmpty.procedureInput, { archiveArtifactIds: [], built: [] });
    } finally {
      await h.stop();
    }
  });

  it('a retry that reruns an expanded forEach step reruns every shard and the step that gathered them; an empty fan-out stays completed', async () => {
    const h = await bootWithArtifacts();
    try {
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });
      let parts: string[] = ['alpha', 'beta'];
      let verifyFailures = 1;
      const ran: string[] = [];
      tasks.registerExecutor(async (runCtx, task) => {
        ran.push(task.id);
        if (task.prompt === 'split') {
          return (await tasks.completeTask(runCtx, task.id, { output: 'split', structuredOutput: { parts } })).task;
        }
        if (task.prompt === 'verify' && verifyFailures > 0) {
          verifyFailures--;
          return tasks.transitionTask(runCtx, task.id, 'failed', { haltCode: 'TESTS_FAILED', haltReason: 'beta broke alpha' });
        }
        return (await tasks.completeTask(runCtx, task.id, { output: 'ok' })).task;
      });
      const steps: PlanStepInput[] = [
        { id: 'split', title: 'Split', prompt: 'split', dependsOn: [] },
        { id: 'build', title: 'Build', prompt: 'build one', dependsOn: ['split'], forEach: { $fromStep: 'split', path: 'parts', itemVar: 'part' } },
        { id: 'integrate', title: 'Integrate', prompt: 'integrate', dependsOn: ['build'] },
        { id: 'verify', title: 'Verify', prompt: 'verify', dependsOn: ['integrate'], retry: { maxAttempts: 2, rerun: ['build'] } },
      ];
      const run = async (planId: string, ids: readonly string[]) => {
        for (const id of ids) {
          await tasks.runTask(ctx, `${planId}-s-${id}`);
          await h.kernel.drainEvents('t1');
        }
      };

      const g = await goals.createGoal(ctx, { title: 'Rebuild after a red verify', kind: 'finite', requireEvidence: false });
      const p = await planner.createPlan(ctx, { goalId: g.id, steps });
      await run(p.id, ['split-a1', 'build__item_0-a1', 'build__item_1-a1', 'integrate-a1', 'verify-a1']);
      // The red verify reset both shards and the step that gathered them, not the split.
      const afterFail = (await planner.getPlan(ctx, p.id))!;
      assert.deepEqual(
        afterFail.steps.map((s) => [s.id, s.status]),
        [['split', 'completed'], ['build__item_0', 'running'], ['build__item_1', 'running'], ['integrate', 'pending'], ['verify', 'pending']]
      );
      const rebuilt = (await tasks.getTask(ctx, `${p.id}-s-build__item_1-a2`))!;
      assert.equal(rebuilt.procedureInput?.part, 'beta', 'a shard reruns its own element');
      assert.ok(rebuilt.contextItems.some((c) => c.kind === 'plan.retry'), 'and gets the failure as context');
      await run(p.id, ['build__item_0-a2', 'build__item_1-a2', 'integrate-a2', 'verify-a2']);
      const done = (await planner.getPlan(ctx, p.id))!;
      assert.equal(done.status, 'completed');
      assert.equal(ran.filter((id) => id.includes('-s-split-')).length, 1);

      // An empty fan-out has nothing to rerun: it stays completed and never runs as a plain step.
      parts = [];
      verifyFailures = 1;
      const g2 = await goals.createGoal(ctx, { title: 'Nothing to rebuild', kind: 'finite', requireEvidence: false });
      const p2 = await planner.createPlan(ctx, { goalId: g2.id, steps });
      await run(p2.id, ['split-a1', 'integrate-a1', 'verify-a1', 'integrate-a2', 'verify-a2']);
      const empty = (await planner.getPlan(ctx, p2.id))!;
      assert.equal(empty.status, 'completed');
      assert.deepEqual(empty.steps.find((s) => s.id === 'build')?.status, 'completed');
      assert.equal(ran.some((id) => id.startsWith(`${p2.id}-s-build`)), false);

      // A retry that would rerun a forEach step together with the step it reads its list from is refused.
      const g3 = await goals.createGoal(ctx, { title: 'Stale shards', kind: 'finite', requireEvidence: false });
      await assert.rejects(
        () =>
          planner.createPlan(ctx, {
            goalId: g3.id,
            steps: steps.map((s) => (s.id === 'verify' ? { ...s, retry: { maxAttempts: 2, rerun: ['split'] } } : s)),
          }),
        (err: unknown) => (err as { code?: string }).code === CODE_INVALID_STEP_RETRY
      );
    } finally {
      await h.stop();
    }
  });

  it('continueOnStepFailure: a failed step blocks only its dependents, independent branches finish; without it they stop', async () => {
    for (const continueOnStepFailure of [true, false]) {
      const h = await bootWithArtifacts();
      try {
        const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
        const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
        const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
        const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });
        tasks.registerExecutor(async (runCtx, task) =>
          task.prompt === 'bad'
            ? tasks.transitionTask(runCtx, task.id, 'failed', { haltCode: 'STEP_ERR', haltReason: 'boom' })
            : (await tasks.completeTask(runCtx, task.id, { output: 'ok' })).task
        );
        const g = await goals.createGoal(ctx, { title: 'Two modules', kind: 'finite', requireEvidence: false });
        const p = await planner.createPlan(ctx, {
          goalId: g.id,
          ...(continueOnStepFailure ? { continueOnStepFailure } : {}),
          steps: [
            { id: 'a', title: 'A', prompt: 'bad', dependsOn: [] },
            { id: 'a2', title: 'A2', prompt: 'after a', dependsOn: ['a'] },
            { id: 'b', title: 'B', prompt: 'b', dependsOn: [] },
            { id: 'b2', title: 'B2', prompt: 'after b', dependsOn: ['b'] },
          ],
        });
        const run = async (id: string) => {
          await tasks.runTask(ctx, `${p.id}-s-${id}-a1`);
          await h.kernel.drainEvents('t1');
        };
        await run('a');
        await run('b');
        let plan = (await planner.getPlan(ctx, p.id))!;
        if (continueOnStepFailure) {
          assert.equal(plan.status, 'active', 'b2 can still run');
          await run('b2');
          plan = (await planner.getPlan(ctx, p.id))!;
          assert.deepEqual(plan.steps.map((s) => [s.id, s.status]), [
            ['a', 'failed'],
            ['a2', 'pending'],
            ['b', 'completed'],
            ['b2', 'completed'],
          ]);
        } else {
          assert.deepEqual(plan.steps.map((s) => [s.id, s.status]), [
            ['a', 'failed'],
            ['a2', 'pending'],
            ['b', 'completed'],
            ['b2', 'pending'],
          ]);
        }
        assert.equal(plan.status, 'paused');
        assert.equal(plan.haltCode, PLAN_STEP_FAILED);
      } finally {
        await h.stop();
      }
    }
  });

  it('a step out of attempts fails and pauses the plan, as before', async () => {
    const h = await bootWithArtifacts();
    try {
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });
      tasks.registerExecutor(async (runCtx, task) =>
        task.prompt === 'build'
          ? (await tasks.completeTask(runCtx, task.id, { output: 'built' })).task
          : tasks.transitionTask(runCtx, task.id, 'failed', { haltCode: 'TESTS_FAILED', haltReason: 'still red' })
      );
      const g = await goals.createGoal(ctx, { title: 'Always red', kind: 'finite', requireEvidence: false });
      const p = await planner.createPlan(ctx, {
        goalId: g.id,
        steps: [
          { id: 'build', title: 'Build', prompt: 'build', dependsOn: [] },
          { id: 'verify', title: 'Verify', prompt: 'verify', dependsOn: ['build'], retry: { maxAttempts: 2, rerun: ['build'] } },
        ],
      });
      for (const id of ['build-a1', 'verify-a1', 'build-a2', 'verify-a2']) {
        await tasks.runTask(ctx, `${p.id}-s-${id}`);
        await h.kernel.drainEvents('t1');
      }
      const final = (await planner.getPlan(ctx, p.id))!;
      assert.equal(final.status, 'paused');
      assert.equal(final.haltCode, PLAN_STEP_FAILED);
      assert.deepEqual(final.steps.map((s) => [s.id, s.status, s.attempt]), [
        ['build', 'completed', 2],
        ['verify', 'failed', 2],
      ]);
    } finally {
      await h.stop();
    }
  });

  it('maxParallelSteps=1 on a DAG runs one step at a time in dependency order', async () => {
    const h = await bootKitInIsolation(plannerKit, {
      level: 'draft',
      kitConfig: { maxParallelSteps: 1 },
      driverDefinitions: drivers(),
      extraKits: [goalsKit, tasksKit, budgetKit, schedulerKit, toolGatewayKit, allowCompleteKit],
      grants: { contextIssuer: ['scheduler'] },
    });
    try {
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });
      tasks.registerExecutor(async (runCtx, task) => (await tasks.completeTask(runCtx, task.id, { output: 'ok' })).task);

      const g = await goals.createGoal(ctx, { title: 'Serial DAG', kind: 'finite', requireEvidence: false });
      const p = await planner.createPlan(ctx, {
        goalId: g.id,
        steps: [
          { id: 'a', title: 'A', prompt: 'A', dependsOn: [] },
          { id: 'b', title: 'B', prompt: 'B', dependsOn: [] },
          { id: 'c', title: 'C', prompt: 'C', dependsOn: ['a', 'b'] },
        ],
      });
      assert.equal(p.activeTaskIds?.length, 1);
      assert.equal(p.steps[0]!.status, 'running');
      assert.equal(p.steps[1]!.status, 'pending');

      await tasks.runTask(ctx, p.activeTaskId!);
      await h.kernel.drainEvents('t1');
      const p2 = (await planner.getPlan(ctx, p.id))!;
      assert.equal(p2.steps[0]!.status, 'completed');
      assert.equal(p2.steps[1]!.status, 'running');
      assert.equal(p2.steps[2]!.status, 'pending');

      await tasks.runTask(ctx, p2.activeTaskId!);
      await h.kernel.drainEvents('t1');
      const p3 = (await planner.getPlan(ctx, p.id))!;
      assert.equal(p3.steps[2]!.status, 'running');

      await tasks.runTask(ctx, p3.activeTaskId!);
      await h.kernel.drainEvents('t1');
      assert.equal((await planner.getPlan(ctx, p.id))?.status, 'completed');
    } finally {
      await h.stop();
    }
  });
  it('a revision that keeps a step id never reuses an earlier task id, even after the step was dropped and brought back', async () => {
    const h = await bootKitInIsolation(plannerKit, {
      level: 'draft',
      kitConfig: { maxParallelSteps: 2 },
      driverDefinitions: drivers(),
      extraKits: [goalsKit, tasksKit, budgetKit, schedulerKit, toolGatewayKit, allowCompleteKit],
      grants: { contextIssuer: ['scheduler'] },
    });
    try {
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });
      tasks.registerExecutor(async (runCtx, task) => (await tasks.completeTask(runCtx, task.id, { output: 'ok' })).task);

      const goal = await goals.createGoal(ctx, { title: 'Revise twice', kind: 'finite', requireEvidence: false });
      const plan = await planner.createPlan(ctx, {
        goalId: goal.id,
        steps: [
          { id: 'x', title: 'X', prompt: 'Do x', dependsOn: [] },
          { id: 'y', title: 'Y', prompt: 'Do y', dependsOn: [] },
        ],
      });
      assert.deepEqual(plan.activeTaskIds, [`${plan.id}-s-x-a1`, `${plan.id}-s-y-a1`]);

      // Same step id, new list: the step gets a fresh task, not the halted `-a1` one.
      const r1 = await planner.revisePlan(ctx, plan.id, { steps: [{ id: 'x', title: 'X2', prompt: 'Do x again' }] });
      assert.equal(r1.steps[0]!.taskId, `${plan.id}-s-x-a2`);
      assert.equal((await tasks.getTask(ctx, `${plan.id}-s-x-a2`))?.prompt, 'Do x again');
      assert.equal((await tasks.getTask(ctx, `${plan.id}-s-x-a1`))?.status, 'halted');

      // Drop `x`, then bring it back: it continues after a2.
      const r2 = await planner.revisePlan(ctx, plan.id, { steps: [{ id: 'z', title: 'Z', prompt: 'Do z' }] });
      assert.equal(r2.steps[0]!.taskId, `${plan.id}-s-z-a1`);
      const r3 = await planner.revisePlan(ctx, plan.id, { steps: [{ id: 'x', title: 'X3', prompt: 'Do x a third time' }] });
      assert.equal(r3.steps[0]!.taskId, `${plan.id}-s-x-a3`);
      assert.equal(r3.stepAttempts?.x, 2);

      await tasks.runTask(ctx, r3.steps[0]!.taskId!);
      await h.kernel.drainEvents('t1');
      const done = (await planner.getPlan(ctx, plan.id))!;
      assert.equal(done.status, 'completed');
      assert.equal(done.steps[0]!.status, 'completed');
    } finally {
      await h.stop();
    }
  });

  it('revising a stale finite plan starts its ready steps again', async () => {
    const h = await bootKitInIsolation(plannerKit, {
      level: 'draft',
      driverDefinitions: drivers(),
      extraKits: [goalsKit, tasksKit, budgetKit, schedulerKit, toolGatewayKit, allowCompleteKit],
      grants: { contextIssuer: ['scheduler'] },
    });
    try {
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });
      tasks.registerExecutor(async (runCtx, task) => (await tasks.completeTask(runCtx, task.id, { output: 'ok' })).task);

      const goal = await goals.createGoal(ctx, { title: 'Two steps', kind: 'finite', requireEvidence: false });
      const plan = await planner.createPlan(ctx, {
        goalId: goal.id,
        steps: [
          { id: 'one', title: 'One', prompt: 'Do one' },
          { id: 'two', title: 'Two', prompt: 'Do two' },
        ],
      });
      await goals.reviseGoal(ctx, goal.id, { title: 'Two steps, revised' });
      await h.kernel.drainEvents('t1');
      // Step one ends while the plan is stale: step two must wait for the revision.
      await tasks.runTask(ctx, plan.activeTaskId!);
      await h.kernel.drainEvents('t1');
      const stale = (await planner.getPlan(ctx, plan.id))!;
      assert.equal(stale.stale, true);
      assert.equal(stale.steps[1]!.status, 'pending');

      const refreshed = await planner.revisePlan(ctx, plan.id, {});
      assert.equal(refreshed.stale, false);
      assert.equal(refreshed.steps[1]!.status, 'running');
      assert.equal(refreshed.steps[1]!.taskId, `${plan.id}-s-two-a1`);
    } finally {
      await h.stop();
    }
  });

  it('a step whose role this workspace may not create refuses the plan up front, and fails the step (not the event) when found later', async () => {
    const h = await bootKitInIsolation(plannerKit, {
      level: 'draft',
      driverDefinitions: drivers(),
      extraKits: [goalsKit, tasksKit, budgetKit, schedulerKit, toolGatewayKit, allowCompleteKit],
      grants: { contextIssuer: ['scheduler'] },
    });
    try {
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });
      tasks.registerExecutor(async (runCtx, task) => (await tasks.completeTask(runCtx, task.id, { output: 'ok' })).task);

      // The tasks kit allows no roles by default: the plan is refused before anything is written.
      const goal = await goals.createGoal(ctx, { title: 'Publish', kind: 'finite', requireEvidence: false });
      await assert.rejects(
        planner.createPlan(ctx, {
          goalId: goal.id,
          steps: [
            { id: 'draft', title: 'Draft', prompt: 'Write it' },
            { id: 'publish', title: 'Publish', prompt: 'Publish it', workerRole: 'publisher' },
          ],
        }),
        (err: unknown) => (err as { code?: unknown }).code === 'WORKER_ROLE_NOT_CREATABLE'
      );
      assert.equal(await planner.getPlanForGoal(ctx, goal.id), undefined);

      const okPlan = await planner.createPlan(ctx, {
        goalId: goal.id,
        steps: [{ id: 'draft', title: 'Draft', prompt: 'Write it' }],
      });
      await assert.rejects(
        planner.revisePlan(ctx, okPlan.id, {
          steps: [{ id: 'publish', title: 'Publish', prompt: 'Publish it', workerRole: 'publisher' }],
        }),
        (err: unknown) => (err as { code?: unknown }).code === 'WORKER_ROLE_NOT_CREATABLE'
      );
      assert.equal((await planner.getPlan(ctx, okPlan.id))?.steps[0]!.id, 'draft');

      // A plan stored before the check (or by another workspace) reaches the refused step from the
      // task.changed listener: the step fails with the refusal code and the plan pauses; the event is
      // handled, so the tenant's later planner events still flow.
      const legacyGoal = await goals.createGoal(ctx, { title: 'Legacy publish', kind: 'finite', requireEvidence: false });
      const first = await tasks.createTask(ctx, { id: 'legacy-pub-s-draft-a1', prompt: 'Write it', goalId: legacyGoal.id });
      const legacy: PlanRecord = {
        id: 'legacy-pub',
        tenantId: 't1',
        goalId: legacyGoal.id,
        goalKind: 'finite',
        goalRevision: 1,
        stale: false,
        status: 'active',
        steps: [
          { id: 'draft', title: 'Draft', prompt: 'Write it', status: 'running', taskId: first.id, attempt: 1 },
          { id: 'publish', title: 'Publish', prompt: 'Publish it', status: 'pending', workerRole: 'publisher' },
        ],
        checksCompleted: 0,
        subtasksCreated: 1,
        activeTaskId: first.id,
        activeTaskIds: [first.id],
        createdAt: ctx.nowIso(),
        updatedAt: ctx.nowIso(),
      };
      await h.store.commit({
        tenantId: 't1',
        writes: [{ kind: 'put', collection: 'plans', id: legacy.id, data: legacy as unknown as Record<string, unknown>, expectedVersion: 0 }],
      });
      await tasks.runTask(ctx, first.id);
      await h.kernel.drainEvents('t1');
      const paused = (await planner.getPlan(ctx, legacy.id))!;
      assert.equal(paused.status, 'paused');
      assert.equal(paused.haltCode, PLAN_STEP_FAILED);
      assert.equal(paused.steps[1]!.status, 'failed');
      assert.equal(paused.steps[1]!.failureCode, 'WORKER_ROLE_NOT_CREATABLE');
      assert.equal(paused.steps[1]!.taskId, undefined);
      assert.equal(paused.activeTaskIds, undefined);
      assert.equal(paused.subtasksCreated, 1);

      // The tenant's next planner event is handled normally.
      await tasks.runTask(ctx, okPlan.activeTaskId!);
      await h.kernel.drainEvents('t1');
      assert.equal((await planner.getPlan(ctx, okPlan.id))?.status, 'completed');

      // Revising the refused step away resumes nothing by itself (the plan stays paused), and with
      // preserveFrozen: false the full step list resets and starts once a person resumes it.
      await planner.revisePlan(ctx, legacy.id, {
        preserveFrozen: false,
        steps: [
          { id: 'draft', title: 'Draft', prompt: 'Write it' },
          { id: 'publish', title: 'Publish', prompt: 'Hand it to a person to publish', dependsOn: ['draft'] },
        ],
      });
      const resumed = await planner.setPlanStatus(ctx, legacy.id, 'active');
      assert.equal(resumed.steps[0]!.taskId, 'legacy-pub-s-draft-a2');
    } finally {
      await h.stop();
    }
  });

  it('gives a step the text of an earlier step\'s artifact with select "artifactContent", never a binary one', async () => {
    const h = await bootKitInIsolation(plannerKit, {
      level: 'draft',
      driverDefinitions: new Map<string, DriverDefinition>([...drivers(), ['blobs', memoryBlobsDriver]]),
      extraKits: [goalsKit, tasksKit, budgetKit, schedulerKit, toolGatewayKit, artifactsKit, allowCompleteKit],
      grants: { contextIssuer: ['scheduler'] },
      kitConfig: { maxParallelSteps: 4 },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const artifacts = h.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT);
      const notes = JSON.stringify({ notes: [{ severity: 'low', summary: 'NOTE_MARKER_51 rename the helper' }] });
      tasks.registerExecutor(async (runCtx, task) => {
        if (task.prompt === 'write') {
          await artifacts.saveArtifact(runCtx, { key: 'notes', kind: 'data', content: notes, contentType: 'application/json', taskId: task.id });
          await artifacts.saveArtifact(runCtx, { key: 'image', kind: 'evidence', content: new Uint8Array([0, 1, 2]), contentType: 'image/png', taskId: task.id });
        }
        return (await tasks.completeTask(runCtx, task.id, { output: 'ok' })).task;
      });
      const plan = await planner.createPlan(ctx, {
        goalId: (await goals.createGoal(ctx, { title: 'Read notes', kind: 'finite', requireEvidence: false })).id,
        steps: [
          { id: 'write', title: 'Write', prompt: 'write' },
          { id: 'read', title: 'Read', prompt: 'read', dependsOn: ['write'], contextFromSteps: [{ $fromStep: 'write', select: 'artifactContent', kind: 'data' }] },
          { id: 'picture', title: 'Picture', prompt: 'picture', dependsOn: ['write'], contextFromSteps: [{ $fromStep: 'write', select: 'artifactContent', kind: 'evidence' }] },
        ],
      });
      const write = (await planner.getPlan(ctx, plan.id))!.steps.find((st) => st.id === 'write')!;
      await tasks.runTask(ctx, write.taskId!);
      await h.kernel.drainEvents('t1');
      const after = (await planner.getPlan(ctx, plan.id))!;
      const read = (await tasks.getTask(ctx, after.steps.find((st) => st.id === 'read')!.taskId!))!;
      const item = read.contextItems.find((c) => c.kind === PLAN_STEP_CONTEXT_KIND)!;
      assert.equal(item.tainted, true);
      assert.deepEqual(item.content, { fromStep: 'write', select: 'artifactContent', value: notes });
      // A binary artifact is never put into a context item: the step that asks for one cannot start.
      const picture = after.steps.find((st) => st.id === 'picture')!;
      assert.deepEqual([picture.taskId, picture.status, picture.failureCode], [undefined, 'failed', 'STEP_REFERENCE_UNRESOLVED']);

      // Filters apply to both artifact selects, and to no other.
      const goal = await goals.createGoal(ctx, { title: 'Bad', kind: 'finite', requireEvidence: false });
      await assert.rejects(
        () =>
          planner.createPlan(ctx, {
            goalId: goal.id,
            steps: [
              { id: 'a', title: 'A', prompt: 'a' },
              { id: 'b', title: 'B', prompt: 'b', dependsOn: ['a'], contextFromSteps: [{ $fromStep: 'a', select: 'output', kind: 'data' }] },
            ],
          }),
        (e: { code?: string }) => e.code === 'INVALID_STEP_REFERENCE'
      );
    } finally {
      await h.stop();
    }
  });

  it('passes a step\'s agent name to each of its tasks, and refuses a step or plan that names its agent twice', async () => {
    const h = await bootKitInIsolation(plannerKit, {
      level: 'draft',
      driverDefinitions: drivers(),
      extraKits: [goalsKit, tasksKit, budgetKit, schedulerKit, toolGatewayKit, allowCompleteKit],
      grants: { contextIssuer: ['scheduler'] },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const goal = async () => (await goals.createGoal(ctx, { title: 'Named agents', kind: 'finite', requireEvidence: false })).id;
      const plan = await planner.createPlan(ctx, {
        goalId: await goal(),
        steps: [{ id: 'write', title: 'Write', prompt: 'write', agentDefName: ' writer ' }],
        replanAgentDefName: 'planner-agent',
      });
      assert.equal(plan.steps[0]!.agentDefName, 'writer');
      assert.equal(plan.replanAgentDefName, 'planner-agent');
      const task = (await tasks.getTask(ctx, plan.steps[0]!.taskId!))!;
      assert.deepEqual([task.agentDefName, task.agentDefId], ['writer', undefined]);

      for (const bad of [
        { steps: [{ id: 'a', title: 'A', prompt: 'a', agentDefName: 'writer', agentDefId: 'writer@v1' }] },
        { steps: [{ id: 'a', title: 'A', prompt: 'a', agentDefName: 'not a name' }] },
        { steps: [{ id: 'a', title: 'A', prompt: 'a' }], replanAgentDefName: 'p', replanAgentDefId: 'p@v1' },
      ]) {
        await assert.rejects(
          async () => planner.createPlan(ctx, { goalId: await goal(), ...bad }),
          (e: { code?: string }) => e.code === 'INVALID_PLAN',
          JSON.stringify(bad)
        );
      }
    } finally {
      await h.stop();
    }
  });

  it('gives every step task the plan\'s own context items first, within bounds', async () => {
    const h = await bootKitInIsolation(plannerKit, {
      level: 'draft',
      driverDefinitions: drivers(),
      extraKits: [goalsKit, tasksKit, budgetKit, schedulerKit, toolGatewayKit, allowCompleteKit],
      grants: { contextIssuer: ['scheduler'] },
      kitConfig: { maxParallelSteps: 2 },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const item = { id: 'request', source: 'admission', tenantId: 't1', kind: 'admission.request', tainted: true, content: { title: 'Untrusted title' } };
      const goal = async () => (await goals.createGoal(ctx, { title: 'With context', kind: 'finite', requireEvidence: false })).id;
      const plan = await planner.createPlan(ctx, {
        goalId: await goal(),
        steps: [
          { id: 'a', title: 'A', prompt: 'a', dependsOn: [] },
          { id: 'b', title: 'B', prompt: 'b', dependsOn: [] },
        ],
        contextItems: [item],
      });
      for (const step of (await planner.getPlan(ctx, plan.id))!.steps) {
        const task = await tasks.getTask(ctx, step.taskId!);
        assert.ok(task, JSON.stringify(step));
        assert.deepEqual(task.contextItems[0], item, step.id);
      }
      await assert.rejects(
        async () => planner.createPlan(ctx, { goalId: await goal(), steps: [{ id: 'a', title: 'A', prompt: 'a' }], contextItems: Array.from({ length: 9 }, (_, i) => ({ ...item, id: `i${i}` })) }),
        (e: { code?: string }) => e.code === 'INVALID_PLAN'
      );
    } finally {
      await h.stop();
    }
  });

  it('bounds each contextFromSteps item by its maxChars (4,000 when unset), within fixed bounds', async () => {
    const h = await bootKitInIsolation(plannerKit, {
      level: 'draft',
      driverDefinitions: drivers(),
      extraKits: [goalsKit, tasksKit, budgetKit, schedulerKit, toolGatewayKit, allowCompleteKit],
      grants: { contextIssuer: ['scheduler'] },
      kitConfig: { maxParallelSteps: 4 },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const long = 'word '.repeat(2_000).trim(); // 9,999 characters
      tasks.registerExecutor(async (runCtx, task) =>
        (
          await tasks.completeTask(runCtx, task.id, {
            output: task.prompt === 'write' ? long : 'ok',
            ...(task.prompt === 'write' ? { structuredOutput: { notes: long } } : {}),
          })
        ).task
      );
      const plan = await planner.createPlan(ctx, {
        goalId: (await goals.createGoal(ctx, { title: 'Read long', kind: 'finite', requireEvidence: false })).id,
        steps: [
          { id: 'write', title: 'Write', prompt: 'write' },
          { id: 'skim', title: 'Skim', prompt: 'skim', dependsOn: ['write'], contextFromSteps: [{ $fromStep: 'write', select: 'output' }] },
          {
            id: 'read',
            title: 'Read',
            prompt: 'read',
            dependsOn: ['write'],
            contextFromSteps: [
              { $fromStep: 'write', select: 'output', maxChars: 12_000 },
              { $fromStep: 'write', select: 'structuredOutput', maxChars: 300 },
            ],
          },
        ],
      });
      const write = (await planner.getPlan(ctx, plan.id))!.steps.find((st) => st.id === 'write')!;
      await tasks.runTask(ctx, write.taskId!);
      await h.kernel.drainEvents('t1');
      const itemsOf = async (stepId: string) => {
        const step = (await planner.getPlan(ctx, plan.id))!.steps.find((st) => st.id === stepId)!;
        const task = (await tasks.getTask(ctx, step.taskId!))!;
        return task.contextItems
          .filter((c) => c.kind === PLAN_STEP_CONTEXT_KIND)
          .map((c) => String((c.content as { value: unknown }).value));
      };
      const [skimmed] = await itemsOf('skim');
      assert.ok(skimmed!.length <= 4_000 && skimmed!.length > 3_000, `default cap: ${skimmed!.length}`);
      const [whole, preview] = await itemsOf('read');
      assert.equal(whole, long, 'a raised cap keeps the whole output');
      assert.ok(preview!.length <= 300, `lowered cap: ${preview!.length}`);
      assert.equal((JSON.parse(preview!) as { _truncated?: boolean })._truncated, true, 'JSON is cut to a preview');

      const badGoal = await goals.createGoal(ctx, { title: 'Bad', kind: 'finite', requireEvidence: false });
      for (const maxChars of [255, 320_001, 1_000.5, '4000']) {
        await assert.rejects(
          () =>
            planner.createPlan(ctx, {
              goalId: badGoal.id,
              steps: [
                { id: 'a', title: 'A', prompt: 'a' },
                { id: 'b', title: 'B', prompt: 'b', dependsOn: ['a'], contextFromSteps: [{ $fromStep: 'a', select: 'output', maxChars: maxChars as number }] },
              ],
            }),
          (e: { code?: string }) => e.code === 'INVALID_STEP_REFERENCE',
          String(maxChars)
        );
      }
      // Up to 320,000 characters: a long spec or plan reaches the steps after it whole.
      const longGoal = await goals.createGoal(ctx, { title: 'Long', kind: 'finite', requireEvidence: false });
      const longPlan = await planner.createPlan(ctx, {
        goalId: longGoal.id,
        steps: [
          { id: 'a', title: 'A', prompt: 'a' },
          { id: 'b', title: 'B', prompt: 'b', dependsOn: ['a'], contextFromSteps: [{ $fromStep: 'a', select: 'output', maxChars: 320_000 }] },
        ],
      });
      assert.equal(longPlan.steps[1]!.contextFromSteps?.[0]?.maxChars, 320_000);
    } finally {
      await h.stop();
    }
  });

  it("gives a step's task the step's outputSchema (fan-out shards too), so its completion must match it, and refuses a plan with one that cannot be enforced", async () => {
    const h = await bootKitInIsolation(plannerKit, {
      level: 'draft',
      driverDefinitions: drivers(),
      extraKits: [goalsKit, tasksKit, budgetKit, schedulerKit, toolGatewayKit, allowCompleteKit],
      grants: { contextIssuer: ['scheduler'] },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const taskOf = async (planId: string, stepId: string) => {
        const step = (await planner.getPlan(ctx, planId))!.steps.find((st) => st.id === stepId)!;
        return (await tasks.getTask(ctx, step.taskId!))!;
      };
      const listSchema = {
        type: 'object',
        required: ['items'],
        additionalProperties: false,
        properties: { items: { type: 'array', items: { type: 'string' } } },
      } as const;
      const doneSchema = { type: 'object', required: ['done'], properties: { done: { type: 'boolean' } } } as const;

      // The first answer of "split" leaves the structured output out; the task does not complete.
      const refusals: string[] = [];
      tasks.registerExecutor(async (runCtx, task) => {
        if (task.prompt === 'split') {
          const first = await tasks.completeTask(runCtx, task.id, { output: 'no json' });
          if (first.completed) return first.task;
          refusals.push(String(first.code));
          return (await tasks.completeTask(runCtx, task.id, { output: 'split', structuredOutput: { items: ['x', 'y'] } })).task;
        }
        return (await tasks.completeTask(runCtx, task.id, { output: 'ok', structuredOutput: { done: true } })).task;
      });

      const plan = await planner.createPlan(ctx, {
        goalId: (await goals.createGoal(ctx, { title: 'Typed', kind: 'finite', requireEvidence: false })).id,
        steps: [
          { id: 'split', title: 'Split', prompt: 'split', outputSchema: listSchema },
          {
            id: 'each',
            title: 'Each',
            prompt: 'each',
            dependsOn: ['split'],
            outputSchema: doneSchema,
            forEach: { $fromStep: 'split', path: 'items', itemVar: 'item' },
          },
        ],
      });
      assert.deepEqual(plan.steps.find((st) => st.id === 'split')?.outputSchema, listSchema);
      const split = await taskOf(plan.id, 'split');
      assert.deepEqual(split.outputSchema, listSchema);

      await tasks.runTask(ctx, split.id);
      await h.kernel.drainEvents('t1');
      assert.deepEqual(refusals, ['OUTPUT_SCHEMA_INVALID'], 'a completion without the structured output is refused');
      assert.deepEqual((await tasks.getTask(ctx, split.id))?.structuredOutput, { items: ['x', 'y'] });
      const shards = (await planner.getPlan(ctx, plan.id))!.steps.filter((st) => st.expandedFromStepId === 'each');
      assert.equal(shards.length, 2);
      for (const shard of shards) {
        assert.deepEqual(shard.outputSchema, doneSchema, shard.id);
        if (shard.taskId !== undefined) assert.deepEqual((await tasks.getTask(ctx, shard.taskId))?.outputSchema, doneSchema, shard.id);
      }

      const badGoal = await goals.createGoal(ctx, { title: 'Bad', kind: 'finite', requireEvidence: false });
      for (const bad of [[], 'object', { type: 'object', patternProperties: { x: { type: 'string' } } }]) {
        await assert.rejects(
          () =>
            planner.createPlan(ctx, {
              goalId: badGoal.id,
              steps: [{ id: 'a', title: 'A', prompt: 'a', outputSchema: bad as never }],
            }),
          (e: { code?: string }) => e.code === 'INVALID_PLAN',
          JSON.stringify(bad)
        );
      }
      assert.equal((await planner.listPlans(ctx)).filter((p) => p.goalId === badGoal.id).length, 0, 'nothing was created');
    } finally {
      await h.stop();
    }
  });

  it("gives every task of a plan the plan's priority and urgency, a step's own over it, and takes them from a model's tool call only when allowed", async () => {
    const boot = (config: Record<string, unknown> = {}) =>
      bootKitInIsolation(plannerKit, {
        level: 'draft',
        driverDefinitions: drivers(),
        extraKits: [goalsKit, tasksKit, budgetKit, schedulerKit, toolGatewayKit, allowCompleteKit],
        grants: { contextIssuer: ['scheduler'] },
        kitConfig: config,
      });
    const h = await boot();
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const taskOf = async (planId: string, stepId: string) => {
        const step = (await planner.getPlan(ctx, planId))!.steps.find((st) => st.id === stepId)!;
        return (await tasks.getTask(ctx, step.taskId!))!;
      };

      tasks.registerExecutor(async (runCtx, task) =>
        (
          await tasks.completeTask(runCtx, task.id, {
            output: 'ok',
            ...(task.prompt === 'split' ? { structuredOutput: { items: ['x', 'y'] } } : {}),
          })
        ).task
      );

      const plain = await planner.createPlan(ctx, {
        goalId: (await goals.createGoal(ctx, { title: 'Plain', kind: 'finite', requireEvidence: false })).id,
        steps: [{ id: 'a', title: 'A', prompt: 'a' }],
      });
      const plainTask = await taskOf(plain.id, 'a');
      assert.deepEqual([plainTask.priority, plainTask.urgency], [undefined, undefined], 'no priority: as before');

      const urgent = await planner.createPlan(ctx, {
        goalId: (await goals.createGoal(ctx, { title: 'Urgent', kind: 'finite', requireEvidence: false })).id,
        priority: 90,
        urgency: 'high',
        steps: [
          { id: 'a', title: 'A', prompt: 'a' },
          { id: 'b', title: 'B', prompt: 'b', dependsOn: ['a'], priority: 10, urgency: 'low' },
        ],
      });
      assert.deepEqual([urgent.priority, urgent.urgency], [90, 'high']);
      const a = await taskOf(urgent.id, 'a');
      assert.deepEqual([a.priority, a.urgency], [90, 'high']);
      await tasks.runTask(ctx, a.id);
      await h.kernel.drainEvents('t1');
      const b = await taskOf(urgent.id, 'b');
      assert.deepEqual([b.priority, b.urgency], [10, 'low'], "a step's own priority over the plan's");

      // Fan-out shards carry it too.
      const fan = await planner.createPlan(ctx, {
        goalId: (await goals.createGoal(ctx, { title: 'Fan', kind: 'finite', requireEvidence: false })).id,
        priority: 70,
        steps: [
          { id: 'split', title: 'Split', prompt: 'split' },
          { id: 'each', title: 'Each', prompt: 'each', dependsOn: ['split'], forEach: { $fromStep: 'split', path: 'items', itemVar: 'item' } },
        ],
      });
      await tasks.runTask(ctx, (await taskOf(fan.id, 'split')).id);
      await h.kernel.drainEvents('t1');
      const shards = (await planner.getPlan(ctx, fan.id))!.steps.filter((st) => st.expandedFromStepId === 'each' && st.taskId !== undefined);
      assert.ok(shards.length >= 1, JSON.stringify((await planner.getPlan(ctx, fan.id))!.steps.map((st) => [st.id, st.status])));
      for (const shard of shards) assert.equal((await tasks.getTask(ctx, shard.taskId!))?.priority, 70, shard.id);

      const badGoal = await goals.createGoal(ctx, { title: 'Bad', kind: 'finite', requireEvidence: false });
      for (const bad of [{ priority: 101 }, { priority: 1.5 }, { urgency: 'now' }]) {
        await assert.rejects(
          () => planner.createPlan(ctx, { goalId: badGoal.id, steps: [{ id: 'a', title: 'A', prompt: 'a' }], ...(bad as object) }),
          (e: { code?: string }) => e.code === 'INVALID_PLAN',
          JSON.stringify(bad)
        );
        await assert.rejects(
          () => planner.createPlan(ctx, { goalId: badGoal.id, steps: [{ id: 'a', title: 'A', prompt: 'a', ...(bad as object) }] }),
          (e: { code?: string }) => e.code === 'INVALID_PLAN',
          `step ${JSON.stringify(bad)}`
        );
      }

      // A model's planner tool call cannot set it, for the plan or a step; trusted code can.
      const g1 = await goals.createGoal(ctx, { title: 'Model plan', kind: 'finite', requireEvidence: false });
      for (const args of [
        { goalId: g1.id, priority: 99, steps: [{ id: 'a', title: 'A', prompt: 'a' }] },
        { goalId: g1.id, steps: [{ id: 'a', title: 'A', prompt: 'a', urgency: 'critical' }] },
      ]) {
        const refused = await tools.invoke(ctx, { toolName: PLANNER_CREATE_PLAN_TOOL, args });
        assert.equal(refused.code, CODE_PLAN_PRIORITY_FORBIDDEN, JSON.stringify(refused));
        assert.equal(refused.untrusted, false, 'a refusal in the kit\'s own words does not taint the run');
      }
      const unknownStep = await tools.invoke(ctx, {
        toolName: PLANNER_CREATE_PLAN_TOOL,
        args: { goalId: g1.id, steps: [{ id: 'a', title: 'A', prompt: 'a', dependsOn: ['nope'] }] },
      });
      assert.deepEqual([unknownStep.code, unknownStep.untrusted], ['INVALID_PLAN_DEPENDENCY', false]);
      assert.equal(await planner.getPlanForGoal(ctx, g1.id), undefined);
      const trusted = await tools.invoke(ctx, {
        toolName: PLANNER_CREATE_PLAN_TOOL,
        args: { goalId: g1.id, priority: 60, startImmediately: false, steps: [{ id: 'a', title: 'A', prompt: 'a' }] },
        modelFree: true,
      });
      assert.equal(trusted.status, 'ok', JSON.stringify(trusted));
      assert.equal((await planner.getPlanForGoal(ctx, g1.id))?.priority, 60);
      const revised = await tools.invoke(ctx, {
        toolName: PLANNER_REVISE_PLAN_TOOL,
        args: { planId: (trusted.data as { planId: string }).planId, steps: [{ id: 'a', title: 'A', prompt: 'a', priority: 5 }] },
      });
      assert.equal(revised.code, CODE_PLAN_PRIORITY_FORBIDDEN);
    } finally {
      await h.stop();
    }

    const allowed = await boot({ allowModelPriority: true });
    try {
      const ctx = allowed.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });
      const goal = await allowed.kernel.requirePort<GoalsPort>(GOALS_PORT).createGoal(ctx, { title: 'Allowed', kind: 'finite', requireEvidence: false });
      const res = await allowed.kernel.requirePort<ToolsPort>(TOOLS_PORT).invoke(ctx, {
        toolName: PLANNER_CREATE_PLAN_TOOL,
        args: { goalId: goal.id, urgency: 'critical', startImmediately: false, steps: [{ id: 'a', title: 'A', prompt: 'a', priority: 40 }] },
      });
      assert.equal(res.status, 'ok', JSON.stringify(res));
      const plan = (await allowed.kernel.requirePort<PlannerPort>(PLANNER_PORT).getPlanForGoal(ctx, goal.id))!;
      assert.deepEqual([plan.urgency, plan.steps[0]!.priority], ['critical', 40]);
    } finally {
      await allowed.stop();
    }
  });

  it('blocks step procedureInput on planner.create_plan and planner.revise_plan model tools by default and permits it when allowModelProcedureInput is true', async () => {
    const hDefault = await bootKitInIsolation(plannerKit, {
      level: 'draft',
      driverDefinitions: drivers(),
      extraKits: [goalsKit, tasksKit, budgetKit, schedulerKit, toolGatewayKit, allowCompleteKit],
      grants: { contextIssuer: ['scheduler'] },
    });
    try {
      const ctx = hDefault.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });
      const goals = hDefault.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const tools = hDefault.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const planner = hDefault.kernel.requirePort<PlannerPort>(PLANNER_PORT);
      const goal = await goals.createGoal(ctx, { title: 'Guarded plan', kind: 'finite', requireEvidence: false });

      const forbiddenCreate = await tools.invoke(ctx, {
        toolName: PLANNER_CREATE_PLAN_TOOL,
        args: {
          goalId: goal.id,
          steps: [{ id: 's1', title: 'Step 1', prompt: 'Do s1', procedureInput: { injected: true } }],
        },
      });
      assert.equal(forbiddenCreate.status, 'error');
      assert.equal(forbiddenCreate.code, CODE_PLAN_PROCEDURE_INPUT_FORBIDDEN);
      assert.equal(await planner.getPlanForGoal(ctx, goal.id), undefined);

      const cleanPlan = await planner.createPlan(ctx, {
        goalId: goal.id,
        startImmediately: false,
        steps: [{ id: 's1', title: 'Step 1', prompt: 'Do s1' }],
      });
      const forbiddenRevise = await tools.invoke(ctx, {
        toolName: PLANNER_REVISE_PLAN_TOOL,
        args: {
          planId: cleanPlan.id,
          steps: [{ id: 's1', title: 'Step 1', prompt: 'Do s1', procedureInput: { injected: true } }],
        },
      });
      assert.equal(forbiddenRevise.status, 'error');
      assert.equal(forbiddenRevise.code, CODE_PLAN_PROCEDURE_INPUT_FORBIDDEN);

      // A model revision that omits procedureInput keeps the operator's input for that step id.
      const opGoal = await goals.createGoal(ctx, { title: 'Operator inputs', kind: 'finite', requireEvidence: false });
      const opPlan = await planner.createPlan(ctx, {
        goalId: opGoal.id,
        startImmediately: false,
        steps: [
          { id: 'build', title: 'Build', prompt: 'Build it', procedureInput: { session: { workspace: 'main' } } },
          { id: 'ship', title: 'Ship', prompt: 'Ship it', dependsOn: ['build'] },
        ],
      });
      const modelRevise = await tools.invoke(ctx, {
        toolName: PLANNER_REVISE_PLAN_TOOL,
        args: {
          planId: opPlan.id,
          steps: [
            { id: 'build', title: 'Build', prompt: 'Build it more carefully' },
            { id: 'ship', title: 'Ship', prompt: 'Ship it', dependsOn: ['build'] },
          ],
        },
      });
      assert.equal(modelRevise.status, 'ok');
      const revised = (await planner.getPlan(ctx, opPlan.id))!;
      assert.deepEqual(revised.steps[0]!.procedureInput, { session: { workspace: 'main' } });
      assert.equal(revised.steps[0]!.prompt, 'Build it more carefully');
      assert.equal(revised.steps[1]!.procedureInput, undefined);

      // A procedureInput that is not a plain object refuses the plan before anything is written.
      const badGoal = await goals.createGoal(ctx, { title: 'Bad input', kind: 'finite', requireEvidence: false });
      for (const bad of [[1, 2], null, 'text']) {
        await assert.rejects(
          () =>
            planner.createPlan(ctx, {
              goalId: badGoal.id,
              steps: [{ id: 's1', title: 'S', prompt: 'P', procedureInput: bad as never }],
            }),
          (err: unknown) => (err as { code?: unknown })?.code === 'INVALID_PROCEDURE_INPUT'
        );
      }
      assert.equal(await planner.getPlanForGoal(ctx, badGoal.id), undefined);

      // A model's fan-out could set executor inputs through itemVar ("lease", "session"): under the
      // gate its elements reach the shards as context only, whatever contextOnly it asked for.
      const tasks = hDefault.kernel.requirePort<TasksPort>(TASKS_PORT);
      tasks.registerExecutor(async (runCtx, task) =>
        task.prompt === 'list modules'
          ? (await tasks.completeTask(runCtx, task.id, { output: 'listed', structuredOutput: { modules: [{ workspace: 'other' }] } })).task
          : task
      );
      const fanGoal = await goals.createGoal(ctx, { title: 'Model fan-out', kind: 'finite', requireEvidence: false });
      const fanOut = await tools.invoke(ctx, {
        toolName: PLANNER_CREATE_PLAN_TOOL,
        args: {
          goalId: fanGoal.id,
          steps: [
            { id: 'list', title: 'List', prompt: 'list modules' },
            {
              id: 'each',
              title: 'Each',
              prompt: 'work on one',
              dependsOn: ['list'],
              forEach: { $fromStep: 'list', path: 'modules', itemVar: 'session', contextOnly: false },
            },
          ],
        },
      });
      assert.equal(fanOut.status, 'ok', JSON.stringify(fanOut));
      const fanPlan = (await planner.getPlanForGoal(ctx, fanGoal.id))!;
      assert.equal(fanPlan.steps[1]!.forEach?.contextOnly, true);
      await tasks.runTask(ctx, `${fanPlan.id}-s-list-a1`);
      await hDefault.kernel.drainEvents('t1');
      const shard = (await tasks.getTask(ctx, `${fanPlan.id}-s-each__item_0-a1`))!;
      assert.equal(shard.procedureInput, undefined, 'the element never becomes a procedureInput');
      const itemContext = shard.contextItems.find((c) => c.id === `plan-item:each__item_0`);
      assert.equal(itemContext?.tainted, true);
      assert.match(JSON.stringify(itemContext?.content), /other/, 'the shard still sees its element as untrusted context');
    } finally {
      await hDefault.stop();
    }

    const hAllowed = await bootKitInIsolation(plannerKit, {
      level: 'draft',
      driverDefinitions: drivers(),
      extraKits: [goalsKit, tasksKit, budgetKit, schedulerKit, toolGatewayKit, allowCompleteKit],
      grants: { contextIssuer: ['scheduler'] },
      kitConfig: { allowModelProcedureInput: true },
    });
    try {
      const ctx = hAllowed.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });
      const goals = hAllowed.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const tools = hAllowed.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const tasks = hAllowed.kernel.requirePort<TasksPort>(TASKS_PORT);
      const goal = await goals.createGoal(ctx, { title: 'Opt-in plan', kind: 'finite', requireEvidence: false });

      const allowed = await tools.invoke(ctx, {
        toolName: PLANNER_CREATE_PLAN_TOOL,
        args: {
          goalId: goal.id,
          steps: [{ id: 's1', title: 'Step 1', prompt: 'Do s1', procedureInput: { session: { workspace: 'main' } } }],
        },
      });
      assert.equal(allowed.status, 'ok');
      const taskIds = (allowed.data as { activeTaskIds: string[] }).activeTaskIds;
      assert.equal(taskIds.length, 1);
      const created = (await tasks.getTask(ctx, taskIds[0]!))!;
      assert.deepEqual(created.procedureInput, { session: { workspace: 'main' } });
    } finally {
      await hAllowed.stop();
    }
  });

  it('forwards bounded redacted diagnostic detail on retry (respecting capture ceiling), halts active tasks on plan cancel, and exposes continueOnStepFailure on planner.create_plan', async () => {
    const stubSecretsKit: KitDefinition = {
      manifest: {
        id: 'stub-secrets',
        version: '0.1.0',
        needs: { minLevel: 'draft' },
        provides: [REDACTOR_PORT],
        requires: [],
        optional: [],
        owns: [],
        collections: [],
        runs: [],
        authorityFor: [],
        contributes: [],
        events: { publishes: [], listens: [] },
        configSchema: EMPTY_CONFIG_SCHEMA,
      },
      contracts: { ports: [REDACTOR_CONTRACT] },
      create() {
        const port: RedactorPort = {
          warmTenant: async () => {},
          redactText: (_ctx, text) => text.replaceAll('sk_live_planner_secret_777', '[REDACTED]'),
          redactValue: <T,>(_ctx: unknown, value: T): T => value,
          containsSecret: (_ctx, text) => text.includes('sk_live_planner_secret_777'),
        };
        return { ports: { [REDACTOR_PORT]: port } };
      },
    };

    const h = await bootKitInIsolation(plannerKit, {
      level: 'draft',
      kitConfig: { maxParallelSteps: 2 },
      driverDefinitions: new Map<string, DriverDefinition>([...drivers(), ['blobs', memoryBlobsDriver]]),
      extraKits: [goalsKit, tasksKit, artifactsKit, budgetKit, schedulerKit, toolGatewayKit, stubSecretsKit, allowCompleteKit],
      grants: { contextIssuer: ['scheduler'] },
    });
    try {
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const artifacts = h.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT);
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });

      let verifyAttempt = 0;
      tasks.registerExecutor(async (runCtx, task) => {
        if (task.prompt === 'prepare-dossier') {
          return (await tasks.completeTask(runCtx, task.id, { output: 'prepared' })).task;
        }
        verifyAttempt++;
        if (verifyAttempt === 1) {
          await artifacts.saveArtifact(runCtx, {
            key: `verify-log/${task.id}`,
            kind: 'data',
            // Long like a review's findings: the rerun step gets far more than the old 4,000 characters.
            content: `Clause 4.2 discrepancy: missing signature date. leaked=sk_live_planner_secret_777 ${'detail '.repeat(4_000)}END-OF-FINDINGS`,
            contentType: 'text/plain; charset=utf-8',
            taskId: task.id,
          });
          return tasks.transitionTask(runCtx, task.id, 'failed', {
            haltCode: 'CHECK_FAILED',
            haltReason: `compliance check failed ${'r'.repeat(15_000)} END-OF-REASON`,
          });
        }
        return (await tasks.completeTask(runCtx, task.id, { output: 'verified' })).task;
      });

      // 1. Retry forwards bounded, redacted data artifact excerpt in tainted plan.retry context.
      const g1 = await goals.createGoal(ctx, { title: 'Compliance dossier', kind: 'finite', requireEvidence: false });
      const p1 = await planner.createPlan(ctx, {
        goalId: g1.id,
        steps: [
          { id: 'draft', title: 'Draft dossier', prompt: 'prepare-dossier', dependsOn: [] },
          {
            id: 'check',
            title: 'Verify dossier',
            prompt: 'check-dossier',
            dependsOn: ['draft'],
            retry: { maxAttempts: 2, rerun: ['draft'] },
          },
        ],
      });
      await tasks.runTask(ctx, `${p1.id}-s-draft-a1`);
      await h.kernel.drainEvents('t1');
      await tasks.runTask(ctx, `${p1.id}-s-check-a1`);
      await h.kernel.drainEvents('t1');

      const draft2 = (await tasks.getTask(ctx, `${p1.id}-s-draft-a2`))!;
      const retryCtx = draft2.contextItems.find((c) => c.kind === PLAN_RETRY_CONTEXT_KIND);
      assert.ok(retryCtx, 'retry context must be attached');
      assert.equal(retryCtx.tainted, true);
      const retryText = String(retryCtx.content);
      assert.match(retryText, /Clause 4\.2 discrepancy: missing signature date\./);
      assert.equal(retryText.includes('sk_live_planner_secret_777'), false, 'secret must be redacted');
      assert.match(retryText, /\[REDACTED\]/);
      // Up to 20,000 characters of reason and 40,000 of diagnostic output reach the rerun step whole.
      assert.match(retryText, /END-OF-REASON/);
      assert.match(retryText, /END-OF-FINDINGS/);

      // 2. Cancelling an active plan halts all active tasks with HALT_PLAN_CANCELLED and clears activeTaskIds.
      const g2 = await goals.createGoal(ctx, { title: 'Cancellable workflow', kind: 'finite', requireEvidence: false });
      const p2 = await planner.createPlan(ctx, {
        goalId: g2.id,
        steps: [
          { id: 'part-a', title: 'Part A', prompt: 'prepare-dossier', dependsOn: [] },
          { id: 'part-b', title: 'Part B', prompt: 'prepare-dossier', dependsOn: [] },
        ],
      });
      assert.equal(p2.activeTaskIds?.length, 2);
      const cancelled = await planner.setPlanStatus(ctx, p2.id, 'cancelled');
      assert.equal(cancelled.status, 'cancelled');
      assert.equal(cancelled.activeTaskIds, undefined);
      assert.equal(cancelled.activeTaskId, undefined);
      for (const tid of p2.activeTaskIds!) {
        const t = (await tasks.getTask(ctx, tid))!;
        assert.equal(t.status, 'halted');
        assert.equal(t.haltCode, HALT_PLAN_CANCELLED);
      }

      // 3. planner.create_plan tool accepts continueOnStepFailure.
      const g3 = await goals.createGoal(ctx, { title: 'Independent streams', kind: 'finite', requireEvidence: false });
      const toolRes = await tools.invoke(ctx, {
        toolName: PLANNER_CREATE_PLAN_TOOL,
        args: {
          goalId: g3.id,
          continueOnStepFailure: true,
          steps: [{ id: 's1', title: 'Stream 1', prompt: 'prepare-dossier' }],
        },
      });
      assert.equal(toolRes.status, 'ok');
      const createdPlanId = (toolRes.data as { planId: string }).planId;
      const fetched = (await planner.getPlan(ctx, createdPlanId))!;
      assert.equal(fetched.continueOnStepFailure, true);
    } finally {
      await h.stop();
    }
  });

  it('composes cleanly in a pure control-plane workspace without any harness.step executor kit (no Z3 error)', async () => {
    const h = await createBaseplateHarness({
      level: 'draft',
      levelRules: [],
      kits: [plannerKit, goalsKit, tasksKit, budgetKit, schedulerKit, toolGatewayKit, allowCompleteKit],
      driverDefinitions: drivers(),
      grants: { contextIssuer: ['scheduler'] },
      kitConfigs: {
        planner: { maxParallelSteps: 4, maxSubtasksPerGoal: 20 },
      },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'control-plane' });
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);

      const goal = await goals.createGoal(ctx, {
        title: 'Pure control plane dispatch',
        kind: 'finite',
        requireEvidence: false,
      });
      const plan = await planner.createPlan(ctx, {
        goalId: goal.id,
        steps: [
          { id: 's1', title: 'Step 1', prompt: 'Dispatch work 1', dependsOn: [] },
          { id: 's2', title: 'Step 2', prompt: 'Dispatch work 2', dependsOn: [] },
        ],
      });
      assert.equal(plan.status, 'active');
      assert.equal(plan.activeTaskIds?.length, 2);
      const task1 = await tasks.getTask(ctx, plan.activeTaskIds![0]!);
      assert.equal(task1?.status, 'queued');
    } finally {
      await h.stop();
    }
  });

  it('resolves array $fromStep references inside procedureInput for parallel fan-in steps', async () => {
    const eng = drivers();
    eng.set('blobs', memoryBlobsDriver);
    const h = await createBaseplateHarness({
      level: 'draft',
      levelRules: [],
      driverDefinitions: eng,
      kits: [tasksKit, goalsKit, budgetKit, schedulerKit, toolGatewayKit, artifactsKit, plannerKit, allowCompleteKit],
      grants: { contextIssuer: ['scheduler'] },
      kitConfigs: {
        planner: { maxParallelSteps: 4 },
      },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'op-1' });
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const artifacts = h.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT);
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);

      tasks.registerExecutor(async (execCtx, task) => {
        if (task.prompt.startsWith('worker-')) {
          await artifacts.saveArtifact(execCtx, {
            key: `delta/${task.prompt}`,
            kind: 'data',
            content: JSON.stringify({ worker: task.prompt }),
            contentType: 'application/vnd.neusym.tree-delta+json',
            taskId: task.id,
          });
        }
        const done = await tasks.completeTask(execCtx, task.id, { output: `done:${task.prompt}` });
        return done.task;
      });

      const goal = await goals.createGoal(ctx, {
        title: 'Parallel fan-in array refs',
        kind: 'finite',
        requireEvidence: false,
      });
      const plan = await planner.createPlan(ctx, {
        goalId: goal.id,
        steps: [
          { id: 'worker-a', title: 'Worker A', prompt: 'worker-a' },
          { id: 'worker-b', title: 'Worker B', prompt: 'worker-b' },
          {
            id: 'integrate',
            title: 'Integrate fan-in',
            prompt: 'integrate',
            dependsOn: ['worker-a', 'worker-b'],
            procedureInput: {
              archiveArtifactIds: [
                { $fromStep: 'worker-a', select: 'artifactId', contentType: 'application/vnd.neusym.tree-delta+json' },
                { $fromStep: 'worker-b', select: 'artifactId', contentType: 'application/vnd.neusym.tree-delta+json' },
              ],
            },
          },
        ],
      });

      const stepA = plan.steps.find((s) => s.id === 'worker-a')!;
      const stepB = plan.steps.find((s) => s.id === 'worker-b')!;
      assert.ok(stepA.taskId && stepB.taskId);
      await Promise.all([tasks.runTask(ctx, stepA.taskId), tasks.runTask(ctx, stepB.taskId)]);
      await h.kernel.drainEvents('t1');

      const updated = (await planner.getPlan(ctx, plan.id))!;
      const integrateStep = updated.steps.find((s) => s.id === 'integrate')!;
      assert.ok(integrateStep.taskId, 'integrate step should have started after both workers completed');
      const integrateTask = (await tasks.getTask(ctx, integrateStep.taskId))!;
      const resolvedIds = (integrateTask.procedureInput as { archiveArtifactIds: string[] }).archiveArtifactIds;
      assert.equal(resolvedIds.length, 2);
      assert.ok(resolvedIds.every((id) => typeof id === 'string' && id.length > 0));
      assert.notEqual(resolvedIds[0], resolvedIds[1]);
    } finally {
      await h.stop();
    }
  });
});

describe('@neusym/kit-planner reacts to goal status changes', () => {
  const boot = () =>
    bootKitInIsolation(plannerKit, {
      level: 'draft',
      driverDefinitions: drivers(),
      extraKits: [goalsKit, tasksKit, budgetKit, schedulerKit, toolGatewayKit, allowCompleteKit],
      grants: { contextIssuer: ['scheduler'] },
    });

  it('a finite plan whose goal was paused dispatches its next step when the goal is active again', async () => {
    const h = await boot();
    try {
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });
      tasks.registerExecutor(async (runCtx, task) => (await tasks.completeTask(runCtx, task.id, { output: 'ok' })).task);
      const goal = await goals.createGoal(ctx, { title: 'Two steps', kind: 'finite', requireEvidence: false });
      const plan = await planner.createPlan(ctx, {
        goalId: goal.id,
        steps: [
          { id: 'one', title: 'One', prompt: 'one' },
          { id: 'two', title: 'Two', prompt: 'two', dependsOn: ['one'] },
        ],
      });

      // Step one finishes while the goal is paused: nothing new starts.
      await goals.setGoalStatus(ctx, goal.id, 'paused');
      await tasks.runTask(ctx, `${plan.id}-s-one-a1`);
      await h.kernel.drainEvents('t1');
      assert.equal(await tasks.getTask(ctx, `${plan.id}-s-two-a1`), undefined);
      assert.equal((await planner.getPlan(ctx, plan.id))?.status, 'active');

      // Resuming the goal picks the plan up where it stopped, once.
      await goals.setGoalStatus(ctx, goal.id, 'active');
      await h.kernel.drainEvents('t1');
      await h.kernel.drainEvents('t1');
      assert.equal((await tasks.getTask(ctx, `${plan.id}-s-two-a1`))?.status, 'queued');
      const resumed = (await planner.getPlan(ctx, plan.id))!;
      assert.equal(resumed.steps.find((s) => s.id === 'two')?.status, 'running');
      assert.equal(resumed.subtasksCreated, 2);
    } finally {
      await h.stop();
    }
  });

  it('a continuous plan whose check came due while its goal was paused runs that check when the goal is active again', async () => {
    const h = await boot();
    try {
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const timers = h.kernel.requirePort<TimersPort>(TIMERS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });
      tasks.registerExecutor(async (runCtx, task) => (await tasks.completeTask(runCtx, task.id, { output: 'healthy' })).task);
      const goal = await goals.createGoal(ctx, { title: 'Watch', kind: 'continuous', requireEvidence: false });
      const plan = await planner.createPlan(ctx, { goalId: goal.id, checkIntervalMs: 30_000 });
      await tasks.runTask(ctx, plan.activeTaskId!);
      await h.kernel.drainEvents('t1');
      assert.ok((await planner.getPlan(ctx, plan.id))?.nextTimerId);

      // The next check comes due while the goal is paused: it is skipped.
      await goals.setGoalStatus(ctx, goal.id, 'paused');
      h.clock.advance(30_000);
      await timers.fireDue();
      await h.kernel.drainEvents('t1');
      assert.equal((await planner.getPlan(ctx, plan.id))?.activeTaskId, undefined);

      await goals.setGoalStatus(ctx, goal.id, 'active');
      await h.kernel.drainEvents('t1');
      const resumed = (await planner.getPlan(ctx, plan.id))!;
      assert.ok(resumed.activeTaskId, 'the overdue check starts once the goal is active');
      assert.equal(resumed.subtasksCreated, 2);
      assert.equal((await tasks.getTask(ctx, resumed.activeTaskId!))?.status, 'queued');
    } finally {
      await h.stop();
    }
  });

  it('cancelling a goal cancels its open plans and halts their running step tasks', async () => {
    const h = await boot();
    try {
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });
      const goal = await goals.createGoal(ctx, { title: 'Two steps', kind: 'finite', requireEvidence: false });
      const plan = await planner.createPlan(ctx, {
        goalId: goal.id,
        steps: [
          { id: 'one', title: 'One', prompt: 'one' },
          { id: 'two', title: 'Two', prompt: 'two', dependsOn: ['one'] },
        ],
      });
      const stepTask = `${plan.id}-s-one-a1`;
      assert.equal((await tasks.getTask(ctx, stepTask))?.status, 'queued');

      await goals.setGoalStatus(ctx, goal.id, 'cancelled');
      await h.kernel.drainEvents('t1');

      const cancelled = (await planner.getPlan(ctx, plan.id))!;
      assert.equal(cancelled.status, 'cancelled');
      assert.equal(cancelled.activeTaskId, undefined);
      const halted = (await tasks.getTask(ctx, stepTask))!;
      assert.equal(halted.status, 'halted');
      assert.equal(halted.haltCode, HALT_PLAN_CANCELLED);
    } finally {
      await h.stop();
    }
  });

  it('continuous plan with subtaskWindowMs enforces rolling window cap and resumes once oldest slot expires instead of permanently pausing', async () => {
    const h = await bootKitInIsolation(plannerKit, {
      level: 'draft',
      driverDefinitions: drivers(),
      extraKits: [goalsKit, tasksKit, budgetKit, schedulerKit, toolGatewayKit, allowCompleteKit],
      grants: { contextIssuer: ['scheduler'] },
      kitConfig: { maxSubtasksPerGoal: 2 },
    });
    try {
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const timers = h.kernel.requirePort<TimersPort>(TIMERS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });
      tasks.registerExecutor(async (runCtx, task) => (await tasks.completeTask(runCtx, task.id, { output: 'healthy' })).task);

      const goal = await goals.createGoal(ctx, { title: 'Continuous review', kind: 'continuous', requireEvidence: false });
      const plan = await planner.createPlan(ctx, {
        goalId: goal.id,
        checkIntervalMs: 10_000,
        subtaskWindowMs: 60_000,
      });

      // Check 1 at t = 0
      const task1Id = plan.activeTaskId!;
      await tasks.runTask(ctx, task1Id);
      await h.kernel.drainEvents('t1');

      // Advance 10s -> Check 2 spawns at t = 10_000
      h.clock.advance(10_000);
      await timers.fireDue();
      await h.kernel.drainEvents('t1');
      const afterCheck2Spawn = (await planner.getPlan(ctx, plan.id))!;
      assert.equal(afterCheck2Spawn.subtasksCreated, 2);
      const task2Id = afterCheck2Spawn.activeTaskId!;
      assert.notEqual(task2Id, task1Id);
      await tasks.runTask(ctx, task2Id);
      await h.kernel.drainEvents('t1');

      // Window [0, 10_000] is now full (2/2), so plan stays active and schedules next timer after t = 60_000.
      const capped = (await planner.getPlan(ctx, plan.id))!;
      assert.equal(capped.status, 'active', 'must not permanently pause with MAX_SUBTASKS_EXCEEDED');
      assert.equal(capped.haltCode, undefined);
      assert.ok(capped.nextTimerId, 'must schedule retry timer for when the oldest window slot expires');

      // At t = 20_000 (still within 60s window), firing timers must not spawn a 3rd task.
      h.clock.advance(10_000);
      await timers.fireDue();
      await h.kernel.drainEvents('t1');
      assert.equal((await planner.getPlan(ctx, plan.id))?.subtasksCreated, 2);
      assert.equal((await planner.getPlan(ctx, plan.id))?.activeTaskId, undefined);

      // Advance past t = 60_001 -> oldest slot expires and Check 3 spawns cleanly!
      h.clock.advance(45_000);
      await timers.fireDue();
      await h.kernel.drainEvents('t1');
      const resumed = (await planner.getPlan(ctx, plan.id))!;
      assert.equal(resumed.status, 'active');
      assert.equal(resumed.subtasksCreated, 3);
      assert.ok(resumed.activeTaskId);
      assert.notEqual(resumed.activeTaskId, task2Id);
    } finally {
      await h.stop();
    }
  });
});

describe('@neusym/kit-planner one open plan per goal', () => {
  it('two concurrent createPlan calls for one goal open one plan; the goal takes a new plan once that one closes', async () => {
    const h = await bootKitInIsolation(plannerKit, {
      level: 'draft',
      driverDefinitions: drivers(),
      extraKits: [goalsKit, tasksKit, budgetKit, schedulerKit, toolGatewayKit, allowCompleteKit],
      grants: { contextIssuer: ['scheduler'] },
    });
    try {
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });
      const goal = await goals.createGoal(ctx, { title: 'One plan', kind: 'finite', requireEvidence: false });
      const input = { goalId: goal.id, steps: [{ id: 'one', title: 'One', prompt: 'one' }] };

      const results = await Promise.allSettled([planner.createPlan(ctx, input), planner.createPlan(ctx, input)]);
      const opened = results.filter((r) => r.status === 'fulfilled');
      const refused = results.filter((r) => r.status === 'rejected');
      assert.equal(opened.length, 1);
      assert.equal(refused.length, 1);
      assert.equal(((refused[0] as PromiseRejectedResult).reason as { code?: string }).code, 'PLAN_ALREADY_EXISTS');
      const plans = await planner.listPlans(ctx);
      assert.equal(plans.length, 1);
      const stepTasks = (await tasks.listTasks!(ctx)).filter((t) => t.goalId === goal.id);
      assert.equal(stepTasks.length, 1);

      // A closed plan frees the goal for the next one.
      await planner.setPlanStatus(ctx, plans[0]!.id, 'cancelled');
      const next = await planner.createPlan(ctx, input);
      assert.equal(next.status, 'active');
      await assert.rejects(() => planner.createPlan(ctx, input), (err: { code?: string }) => err.code === 'PLAN_ALREADY_EXISTS');
    } finally {
      await h.stop();
    }
  });
});
