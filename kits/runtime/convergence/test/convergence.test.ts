import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CONVERGENCE_FEEDBACK_CONTEXT_KIND,
  CONVERGENCE_PORT,
  HALT_SAME_SAW_REPEATED,
  buildConvergenceContractCases,
  type ConvergencePort,
} from '@neusym/contract-convergence';
import { POINT_CONTEXT_BUILD, POINT_HARNESS_STEP } from '@neusym/contract-executor';
import { GOALS_PORT, type GoalsPort } from '@neusym/contract-goals';
import { PLANNER_PORT, PLAN_STEP_STALLED, type PlannerPort } from '@neusym/contract-planner';
import { POINT_TASK_COMPLETE, TASKS_POINTS, TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import { WORKING_STATE_PORT, type WorkingStatePort } from '@neusym/contract-working-state';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryQueueDriver from '@neusym/driver-queue-memory';
import memoryStoreDriver from '@neusym/driver-store-memory';
import budgetKit from '@neusym/kit-budget';
import goalsKit from '@neusym/kit-goals';
import plannerKit from '@neusym/kit-planner';
import schedulerKit from '@neusym/kit-scheduler';
import tasksKit from '@neusym/kit-tasks';
import toolGatewayKit from '@neusym/kit-tool-gateway';
import workingStateKit from '@neusym/kit-working-state';
import { EMPTY_CONFIG_SCHEMA, type DriverDefinition, type KitDefinition } from '@neusym/sdk';
import { bootKitInIsolation, createBaseplateHarness } from '@neusym/testkit';
import convergenceKit from '../src/index.js';

const drivers = (): Map<string, DriverDefinition> =>
  new Map<string, DriverDefinition>([
    ['store', memoryStoreDriver],
    ['bus', inprocBusDriver],
  ]);

const allowCompleteKit: KitDefinition = {
  manifest: {
    id: 'test-conv-allow-complete',
    version: '0.1.0',
    needs: { minLevel: 'review' },
    provides: [],
    requires: [],
    optional: [],
    owns: [],
    collections: [],
    runs: [],
    contributes: [{ point: POINT_TASK_COMPLETE, kind: 'guard', stage: 'allow-all', phase: 'authority' }],
    events: { publishes: [], listens: [] },
    authorityFor: [POINT_TASK_COMPLETE],
    configSchema: EMPTY_CONFIG_SCHEMA,
  },
  contracts: { points: [...TASKS_POINTS] },
  create() {
    return { guards: { 'allow-all': () => ({ decision: 'allow' }) } };
  },
};

describe('@neusym/kit-convergence (contract suite + guards + planner integration)', () => {
  const cases = buildConvergenceContractCases(async () => {
    const h = await bootKitInIsolation(convergenceKit, {
      level: 'review',
      driverDefinitions: drivers(),
      stubPorts: { [TASKS_PORT]: {} },
    });
    return {
      convergence: h.kernel.requirePort<ConvergencePort>(CONVERGENCE_PORT),
      ctx: h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'op-1' }),
      otherTenantCtx: h.kernel.createContext({ tenantId: 'tenant-b', actorId: 'op-2' }),
      cleanup: () => h.stop(),
    };
  });

  for (const c of cases) {
    it(`contract: ${c.name}`, () => c.run());
  }

  it('denies harness.step with HALT_SAME_SAW_REPEATED when stalled, mirrors dead-end into working-state, and collects feedback', async () => {
    const h = await bootKitInIsolation(convergenceKit, {
      level: 'review',
      driverDefinitions: drivers(),
      extraKits: [workingStateKit],
      stubPorts: { [TASKS_PORT]: {} },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'op-1' });
      const conv = h.kernel.requirePort<ConvergencePort>(CONVERGENCE_PORT);
      const ws = h.kernel.requirePort<WorkingStatePort>(WORKING_STATE_PORT);

      await conv.recordAttempt(ctx, {
        scopeId: 'goal-stagnant',
        attemptKey: 'k1',
        expected: 'Check green',
        stageReached: 'verify',
        failureSignatures: ['ERR_TIMEOUT'],
        saw: 'Timed out waiting for socket',
      });
      // Still active after 1 attempt
      const stepOk = await h.kernel.runGuards(POINT_HARNESS_STEP, ctx, { goalId: 'goal-stagnant', step: 1 });
      assert.equal(stepOk.decision, 'allow');

      // Second identical SAW -> stalls
      await conv.recordAttempt(ctx, {
        scopeId: 'goal-stagnant',
        attemptKey: 'k2',
        stageReached: 'verify',
        failureSignatures: ['ERR_TIMEOUT'],
        saw: 'Timed out waiting for socket again',
      });
      const stepDenied = await h.kernel.runGuards(POINT_HARNESS_STEP, ctx, { goalId: 'goal-stagnant', step: 2 });
      assert.equal(stepDenied.decision, 'deny');
      assert.equal(stepDenied.code, HALT_SAME_SAW_REPEATED);

      // Dead-ends mirrored into working-state
      const ledger = await ws.getState(ctx, 'goal-stagnant');
      assert.equal(ledger?.tried.length, 2);
      // The SAW text came from a failed run, so the mirrored ledger stays untrusted.
      assert.equal(ledger?.modelWritten, true);

      // Context collector emits structured feedback
      const ctxItems = await h.kernel.runContextPipeline(POINT_CONTEXT_BUILD, ctx, { goalId: 'goal-stagnant' }, []);
      const fb = ctxItems.find((i) => i.kind === CONVERGENCE_FEEDBACK_CONTEXT_KIND);
      assert.ok(fb);
      assert.equal(fb.tainted, true);
      const wsLedgerItem = ctxItems.find((i) => i.id === 'working-state:ledger:goal-stagnant');
      assert.ok(wsLedgerItem);
      assert.equal(wsLedgerItem.tainted, true);
    } finally {
      await h.stop();
    }
  });

  it('pauses planner with PLAN_STEP_STALLED when a retried step repeats an identical failure fingerprint', async () => {
    const h = await createBaseplateHarness({
      level: 'draft',
      levelRules: [],
      kits: [tasksKit, goalsKit, budgetKit, schedulerKit, plannerKit, toolGatewayKit, convergenceKit, allowCompleteKit],
      grants: { contextIssuer: ['scheduler'] },
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['queue', memoryQueueDriver],
      ]),
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);

      tasks.registerExecutor(async (runCtx, task) =>
        tasks.transitionTask(runCtx, task.id, 'failed', {
          haltCode: 'VERIFY_RED',
          haltReason: 'Assertion failed identically',
        })
      );

      const goal = await goals.createGoal(ctx, { title: 'Stall test', kind: 'finite', requireEvidence: false });
      const plan = await planner.createPlan(ctx, {
        goalId: goal.id,
        steps: [
          {
            id: 'verify',
            title: 'Verify build',
            prompt: 'Run verification',
            retry: { maxAttempts: 5 },
          },
        ],
      });

      // Attempt 1 fails -> retries (attempt 2)
      await tasks.runTask(ctx, plan.activeTaskId!);
      await h.kernel.drainEvents('t1');
      const mid = (await planner.getPlan(ctx, plan.id))!;
      assert.equal(mid.status, 'active');
      assert.equal(mid.steps[0]!.attempt, 2);

      // Attempt 2 fails with the exact same signature -> stalls instead of wasting attempts 3..5!
      await tasks.runTask(ctx, mid.activeTaskId!);
      await h.kernel.drainEvents('t1');
      const stalled = (await planner.getPlan(ctx, plan.id))!;
      assert.equal(stalled.status, 'paused');
      assert.equal(stalled.haltCode, PLAN_STEP_STALLED);
    } finally {
      await h.stop();
    }
  });

  it('autoTrackTaskFailures never pre-empts the planner: two steps failing with one halt code do not stall the plan', async () => {
    // convergence is listed (and so hears task.changed) before the planner: its own record of a
    // failed step task lands first and must give way to the planner's per-step record.
    const h = await createBaseplateHarness({
      level: 'draft',
      levelRules: [],
      kits: [tasksKit, goalsKit, budgetKit, schedulerKit, convergenceKit, plannerKit, toolGatewayKit, allowCompleteKit],
      kitConfigs: { convergence: { autoTrackTaskFailures: true } },
      grants: { contextIssuer: ['scheduler'] },
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['queue', memoryQueueDriver],
      ]),
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
      const conv = h.kernel.requirePort<ConvergencePort>(CONVERGENCE_PORT);

      // The first attempt of every step fails the same way; later attempts succeed.
      tasks.registerExecutor(async (runCtx, task) =>
        task.id.endsWith('-a1')
          ? tasks.transitionTask(runCtx, task.id, 'failed', { haltCode: 'VERIFY_RED', haltReason: 'Assertion failed' })
          : (await tasks.completeTask(runCtx, task.id, { output: 'ok' })).task
      );

      const goal = await goals.createGoal(ctx, { title: 'Two steps', kind: 'finite', requireEvidence: false });
      const plan = await planner.createPlan(ctx, {
        goalId: goal.id,
        steps: [
          { id: 'build', title: 'Build', prompt: 'Build it', retry: { maxAttempts: 3 } },
          { id: 'verify', title: 'Verify', prompt: 'Verify it', dependsOn: ['build'], retry: { maxAttempts: 3 } },
        ],
      });

      const runActive = async (): Promise<void> => {
        const curr = (await planner.getPlan(ctx, plan.id))!;
        await tasks.runTask(ctx, curr.activeTaskId!);
        await h.kernel.drainEvents('t1');
      };
      await runActive(); // build a1 fails -> retried
      await runActive(); // build a2 completes -> verify a1 dispatched
      await runActive(); // verify a1 fails with the same halt code, at another step

      const after = (await planner.getPlan(ctx, plan.id))!;
      assert.equal(after.status, 'active', `plan must not stall: ${after.haltCode ?? ''}`);
      assert.equal(after.steps.find((s) => s.id === 'verify')!.attempt, 2);

      const ledger = (await conv.getLedger(ctx, goal.id))!;
      assert.equal(ledger.status, 'active');
      // The planner's per-step records replaced the generic ones the kit wrote first.
      assert.deepEqual(
        ledger.attempts.map((a) => a.stageReached),
        ['build', 'verify']
      );
    } finally {
      await h.stop();
    }
  });
  it('tells tool failures apart by arguments and reason, and marks a task tracked on its own converged when it completes', async () => {
    const h = await createBaseplateHarness({
      level: 'draft',
      levelRules: [],
      kits: [tasksKit, goalsKit, budgetKit, schedulerKit, convergenceKit, plannerKit, toolGatewayKit, allowCompleteKit],
      kitConfigs: { convergence: { autoTrackToolFailures: true, autoTrackTaskFailures: true, maxSameSawRepeats: 2 } },
      grants: { contextIssuer: ['scheduler'] },
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['queue', memoryQueueDriver],
      ]),
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'lead-1' });
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const conv = h.kernel.requirePort<ConvergencePort>(CONVERGENCE_PORT);
      tools.registerTool({
        name: 'fetch_page',
        description: 'Fetches a page.',
        effect: 'read',
        inputSchema: { type: 'object', properties: { url: { type: 'string' } } },
        execute: (args) => {
          throw new Error(`timeout after 3${String(args.url).length}ms reading ${String(args.url)}`);
        },
      });
      const task = await tasks.createTask(ctx, { prompt: 'Read two pages' });
      const inTask = h.kernel.createContext({ tenantId: 't1', actorId: 'agent', taskId: task.id });
      const call = async (url: string) => {
        await tools.invoke(inTask, { toolName: 'fetch_page', args: { url } });
        await h.kernel.drainEvents('t1');
      };

      // Two pages failing: different arguments, so no repeat.
      await call('https://a.example/one');
      await call('https://a.example/two');
      assert.equal((await conv.getLedger(ctx, task.id))?.status, 'active');
      // The same page failing again (only its timing differs) is the repeat that stalls.
      await call('https://a.example/one');
      assert.equal((await conv.getLedger(ctx, task.id))?.status, 'stalled');

      // The task completes after all: tracked on its own, its scope converged.
      tasks.registerExecutor(async (runCtx, t) => (await tasks.completeTask(runCtx, t.id, { output: 'done' })).task);
      assert.equal((await tasks.runTask(ctx, task.id)).status, 'completed');
      await h.kernel.drainEvents('t1');
      assert.equal((await conv.getLedger(ctx, task.id))?.status, 'converged');
    } finally {
      await h.stop();
    }
  });
});
