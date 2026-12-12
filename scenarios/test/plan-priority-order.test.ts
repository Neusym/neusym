import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { GOALS_PORT, type GoalsPort } from '@neusym/contract-goals';
import { PLANNER_PORT, type PlannerPort } from '@neusym/contract-planner';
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

// A plan's priority reaches its tasks, and a worker pool with one free slot takes the more urgent
// plan's waiting work first, even when it was queued later.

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

describe("A plan's priority orders its work in the worker pool", () => {
  it('leases the higher-priority plan first with one slot; a plan without one waits its turn in arrival order', async () => {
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
        'procedure-executor': { tools: { worker: 'step.run' } },
        'worker-pool': { concurrency: 1, allowedRoles: ['worker'] },
      },
    });
    try {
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
      const plan = async (label: string, priority?: number) =>
        planner.createPlan(ctx, {
          goalId: (await goals.createGoal(ctx, { title: label, kind: 'finite', requireEvidence: false })).id,
          ...(priority !== undefined ? { priority } : {}),
          steps: [{ id: 'only', title: label, prompt: label, workerRole: 'worker', procedureInput: { label } }],
        });

      // Queued in this order: two plain plans, then an urgent one.
      await plan('plain-1');
      await plan('plain-2');
      await plan('urgent', 90);
      await h.kernel.drainEvents('t1');

      for (let i = 0; i < 3; i++) {
        const report = await workers.runPending({ tenantId: 't1' });
        assert.equal(report.leased, 1, 'one slot');
        await h.kernel.drainEvents('t1');
      }
      assert.deepEqual(ran, ['urgent', 'plain-1', 'plain-2']);
    } finally {
      await h.stop();
    }
  });
});
