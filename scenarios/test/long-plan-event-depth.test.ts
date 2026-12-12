import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { GOALS_PORT, type GoalsPort } from '@neusym/contract-goals';
import {
  EVENT_PLAN_BUDGET_EXHAUSTED,
  PLAN_EVENT_DEPTH_EXCEEDED,
  PLANNER_PORT,
  type PlanBudgetExhaustedPayload,
  type PlannerPort,
  type PlanRecord,
} from '@neusym/contract-planner';
import { POINT_TASK_COMPLETE, TASKS_POINTS } from '@neusym/contract-tasks';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import { WORKERS_PORT, type WorkersPort } from '@neusym/contract-workers';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryQueueDriver from '@neusym/driver-queue-memory';
import memoryStoreDriver from '@neusym/driver-store-memory';
import budgetKit from '@neusym/kit-budget';
import goalsKit from '@neusym/kit-goals';
import plannerKit from '@neusym/kit-planner';
import procedureExecutorKit from '@neusym/kit-procedure-executor';
import schedulerKit from '@neusym/kit-scheduler';
import tasksKit from '@neusym/kit-tasks';
import toolGatewayKit from '@neusym/kit-tool-gateway';
import workerPoolKit from '@neusym/kit-worker-pool';
import { EMPTY_CONFIG_SCHEMA, type DriverDefinition, type KitDefinition } from '@neusym/sdk';
import { createBaseplateHarness } from '@neusym/testkit';

// A plan longer than the event depth limit runs to the end: each step is dispatched from the plan's
// own place in its event chain, not one hop below the step before it.

const allowCompleteKit: KitDefinition = {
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
    configSchema: EMPTY_CONFIG_SCHEMA,
  },
  contracts: { points: TASKS_POINTS },
  create: () => ({ guards: { allow: () => ({ decision: 'allow' as const }) } }),
};

async function bootPlanner(options: { readonly maxEventDepth?: number } = {}) {
  const h = await createBaseplateHarness({
    level: 'draft',
    levelRules: [],
    driverDefinitions: new Map<string, DriverDefinition>([
      ['store', memoryStoreDriver],
      ['bus', inprocBusDriver],
      ['queue', memoryQueueDriver],
    ]),
    kits: [tasksKit, goalsKit, budgetKit, schedulerKit, plannerKit, toolGatewayKit, procedureExecutorKit, workerPoolKit, allowCompleteKit],
    grants: { contextIssuer: ['scheduler', 'worker-pool'] },
    kitConfigs: {
      tasks: { allowedCreateRoles: ['*'] },
      planner: { maxSubtasksPerGoal: 40 },
      'procedure-executor': { tools: { worker: 'step.run' } },
      'worker-pool': { concurrency: 1, allowedRoles: ['worker'] },
    },
    ...(options.maxEventDepth !== undefined ? { maxEventDepth: options.maxEventDepth } : {}),
  });
  const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'ops' });
  const ran: string[] = [];
  h.kernel.requirePort<ToolsPort>(TOOLS_PORT).registerTool({
    name: 'step.run',
    description: 'Runs a step',
    effect: 'read',
    inputSchema: { type: 'object', properties: {} },
    async execute(args) {
      ran.push(String(args.label));
      return { untrusted: false, data: { ran: args.label } };
    },
  });
  const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
  const planner = h.kernel.requirePort<PlannerPort>(PLANNER_PORT);
  const workers = h.kernel.requirePort<WorkersPort>(WORKERS_PORT);
  /** A plan of `n` steps, each depending on the one before. */
  const sequentialPlan = async (n: number) => {
    const labels = Array.from({ length: n }, (_, i) => `s${i + 1}`);
    const plan = await planner.createPlan(ctx, {
      goalId: (await goals.createGoal(ctx, { title: 'Long', kind: 'finite', requireEvidence: false })).id,
      steps: labels.map((label, i) => ({
        id: label,
        title: label,
        prompt: label,
        workerRole: 'worker',
        procedureInput: { label },
        ...(i > 0 ? { dependsOn: [labels[i - 1]!] } : {}),
      })),
    });
    return { plan, labels };
  };
  /** Runs queued work until the plan is no longer active (or nothing more happens). */
  const runWhileActive = async (planId: string) => {
    await h.kernel.drainEvents('t1');
    for (let i = 0; i < 60 && (await planner.getPlan(ctx, planId))?.status === 'active'; i++) {
      const report = await workers.runPending({ tenantId: 't1' });
      await h.kernel.drainEvents('t1');
      if (report.leased === 0 && (await planner.getPlan(ctx, planId))?.status === 'active') break;
    }
    return (await planner.getPlan(ctx, planId))!;
  };
  return { h, ctx, ran, planner, sequentialPlan, runWhileActive };
}

describe('A long plan and the event depth limit', () => {
  it('runs 20 sequential steps through the worker pool to the end', async () => {
    const { h, ran, sequentialPlan, runWhileActive } = await bootPlanner();
    try {
      const { plan, labels } = await sequentialPlan(20);
      assert.ok(plan.chainAnchorId, 'a finite plan keeps its place in its event chain');
      const done = await runWhileActive(plan.id);
      assert.deepEqual(ran, labels);
      assert.equal(done.status, 'completed', JSON.stringify(done.steps.map((s) => [s.id, s.status])));
    } finally {
      await h.stop();
    }
  });

  it('pauses a plan without its chain place with PLAN_EVENT_DEPTH_EXCEEDED at the limit, and goes on when resumed', async () => {
    const { h, ctx, ran, planner, sequentialPlan, runWhileActive } = await bootPlanner();
    try {
      const { plan, labels } = await sequentialPlan(20);
      // As a plan made before plans kept their place: drop the anchor from the stored record.
      const doc = (await h.store.get('t1', 'plans', plan.id))!;
      const { chainAnchorId: _dropped, ...legacy } = doc.data as unknown as PlanRecord;
      await h.store.commit({
        tenantId: 't1',
        writes: [{ kind: 'put', collection: 'plans', id: plan.id, data: legacy as unknown as Record<string, unknown>, expectedVersion: doc.version }],
      });

      const paused = await runWhileActive(plan.id);
      assert.equal(paused.status, 'paused');
      assert.equal(paused.haltCode, PLAN_EVENT_DEPTH_EXCEEDED);
      const before = ran.length;
      assert.ok(before > 3 && before < labels.length, `stopped part-way: ${before}`);
      // Nothing is left failing: the delivery was answered by pausing the plan.
      assert.deepEqual(await h.kernel.listDeliveryFailures('t1'), []);

      // Resumed by a person, it continues from a fresh chain.
      await planner.setPlanStatus(ctx, plan.id, 'active');
      const again = await runWhileActive(plan.id);
      assert.ok(ran.length > before, 'it went on');
      assert.deepEqual(ran, labels.slice(0, ran.length), 'in order, each step once');
      assert.ok(again.status === 'completed' || again.haltCode === PLAN_EVENT_DEPTH_EXCEEDED, again.status);
    } finally {
      await h.stop();
    }
  });

  it("pauses an anchored plan whose own work passes the limit, and publishes it for alerts", async () => {
    // A limit of one hop: a plan's completion, committed one hop below its last step's event, is refused.
    const { h, ran, sequentialPlan, runWhileActive } = await bootPlanner({ maxEventDepth: 1 });
    try {
      const { plan, labels } = await sequentialPlan(3);
      const paused = await runWhileActive(plan.id);
      assert.deepEqual(ran, labels);
      assert.equal(paused.status, 'paused');
      assert.equal(paused.haltCode, PLAN_EVENT_DEPTH_EXCEEDED);
      const published = await h.kernel.readEvents('t1', { types: [EVENT_PLAN_BUDGET_EXHAUSTED] });
      assert.deepEqual(
        published.map((e) => (e.payload as PlanBudgetExhaustedPayload).haltCode),
        [PLAN_EVENT_DEPTH_EXCEEDED]
      );
    } finally {
      await h.stop();
    }
  });
});
