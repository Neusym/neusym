import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { GOALS_PORT, type GoalsPort } from '@neusym/contract-goals';
import { PLANNER_PORT, type PlannerPort } from '@neusym/contract-planner';
import { POINT_TASK_COMPLETE, TASKS_POINTS, TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { WORKERS_PORT, type WorkersPort } from '@neusym/contract-workers';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryQueueDriver from '@neusym/driver-queue-memory';
import memoryStoreDriver from '@neusym/driver-store-memory';
import budgetKit from '@neusym/kit-budget';
import goalsKit from '@neusym/kit-goals';
import plannerKit from '@neusym/kit-planner';
import schedulerKit from '@neusym/kit-scheduler';
import tasksKit from '@neusym/kit-tasks';
import toolGatewayKit from '@neusym/kit-tool-gateway';
import workerPoolKit from '@neusym/kit-worker-pool';
import type { DriverDefinition, KitDefinition } from '@neusym/sdk';
import { createBaseplateHarness, FakeClock } from '@neusym/testkit';

// A plan for a goal that never ends sets the timer of its next check when the last one ends. With its
// checks run by workers, each timer sat deeper in the event chain than the one before, so the fourth
// check never started: its timer's signal was refused at the kernel's event depth limit, again and
// again, while the plan still read `active`.

const TENANT = 't1';
const INTERVAL_MS = 60_000;

const allowComplete: KitDefinition = {
  manifest: {
    id: 'allow-complete',
    version: '0.1.0',
    needs: { minLevel: 'draft' },
    provides: [],
    requires: [],
    optional: [],
    owns: [],
    collections: [],
    runs: [],
    authorityFor: [POINT_TASK_COMPLETE],
    contributes: [{ point: POINT_TASK_COMPLETE, kind: 'guard', stage: 'allow', phase: 'authority' }],
    events: { publishes: [], listens: [] },
    configSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  contracts: { points: TASKS_POINTS },
  create: () => ({ guards: { allow: () => ({ decision: 'allow' as const }) } }),
};

async function boot(plannerConfig: Record<string, unknown>) {
  const clock = new FakeClock();
  const h = await createBaseplateHarness({
    clock,
    level: 'draft',
    levelRules: [],
    driverDefinitions: new Map<string, DriverDefinition>([
      ['store', memoryStoreDriver],
      ['bus', inprocBusDriver],
      ['queue', memoryQueueDriver],
    ]),
    kits: [tasksKit, goalsKit, budgetKit, schedulerKit, toolGatewayKit, plannerKit, workerPoolKit, allowComplete],
    grants: { contextIssuer: ['scheduler', 'worker-pool'] },
    kitConfigs: { planner: plannerConfig },
  });
  const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
  const workers = h.kernel.requirePort<WorkersPort>(WORKERS_PORT);
  let checks = 0;
  tasks.registerExecutor(async (c, task) => {
    checks++;
    return (await tasks.completeTask(c, task.id, { output: 'nothing to do' })).task;
  });
  /** One interval as a host runs it: events delivered, queued checks run, then the due timers fired. */
  const interval = async (ms = INTERVAL_MS) => {
    for (let i = 0; i < 2; i++) {
      await h.kernel.drainEvents(TENANT);
      await workers.runPending({});
    }
    await h.kernel.drainEvents(TENANT);
    clock.advance(ms);
    await h.kernel.requirePort<{ fireDue(): Promise<unknown> }>('timers@1').fireDue();
  };
  return {
    h,
    interval,
    checks: () => checks,
    goals: h.kernel.requirePort<GoalsPort>(GOALS_PORT),
    planner: h.kernel.requirePort<PlannerPort>(PLANNER_PORT),
    maxDepth: async () => Math.max(...(await h.kernel.readEvents(TENANT, {})).map((e) => e.depth ?? 0)),
  };
}

describe('A plan that repeats a check and the event depth limit', () => {
  for (const startImmediately of [true, false]) {
    it(`runs a check every interval for as long as its goal is open (${startImmediately ? 'first check at once' : 'first check after an interval'})`, async () => {
      const { h, goals, planner, interval, checks, maxDepth } = await boot({ maxSubtasksPerGoal: 100 });
      try {
        // Made by work that is itself some hops into a chain, as an agent's plan is.
        const ctx = h.kernel.createContext({ tenantId: TENANT, actorId: 'agent', eventDepth: 2 });
        const goal = await goals.createGoal(ctx, { title: 'Watch the queue', kind: 'continuous', requireEvidence: false });
        const plan = await planner.createPlan(ctx, { goalId: goal.id, checkIntervalMs: INTERVAL_MS, startImmediately });
        for (let i = 0; i < 25; i++) await interval();
        const now = (await planner.getPlan(ctx, plan.id))!;
        assert.equal(now.status, 'active');
        assert.equal(checks(), startImmediately ? 25 : 24);
        assert.equal(now.checksCompleted, checks());
        assert.ok((await maxDepth()) <= 6, `stayed ${await maxDepth()} hops deep`);
        assert.deepEqual(await h.kernel.listDeliveryFailures(TENANT), []);
      } finally {
        await h.stop();
      }
    });
  }

  it('goes on past its limit of checks per window, when the oldest check leaves the window', async () => {
    const { h, goals, planner, interval, checks } = await boot({ maxSubtasksPerGoal: 3, subtaskWindowMs: 60 * INTERVAL_MS });
    try {
      const ctx = h.kernel.createContext({ tenantId: TENANT, actorId: 'agent' });
      const goal = await goals.createGoal(ctx, { title: 'Watch the queue', kind: 'continuous', requireEvidence: false });
      const plan = await planner.createPlan(ctx, { goalId: goal.id, checkIntervalMs: INTERVAL_MS });
      for (let i = 0; i < 10; i++) await interval();
      assert.equal(checks(), 3, 'three checks in the first window');
      for (let window = 2; window <= 6; window++) {
        for (let i = 0; i < 6; i++) await interval(10 * INTERVAL_MS + 1);
        assert.ok(checks() >= 3 * (window - 1) + 1, `${checks()} checks after window ${window}`);
      }
      assert.equal((await planner.getPlan(ctx, plan.id))!.status, 'active');
      assert.deepEqual(await h.kernel.listDeliveryFailures(TENANT), []);
    } finally {
      await h.stop();
    }
  });
});
