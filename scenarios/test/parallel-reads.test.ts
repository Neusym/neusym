import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BUDGET_PORT, type BudgetPort } from '@neusym/contract-budget';
import { EVALS_PORT, type EvalsPort } from '@neusym/contract-evals';
import { SCHEDULER_PORT, type SchedulerPort } from '@neusym/contract-scheduler';
import {
  POINT_TASK_COMPLETE,
  TASKS_POINTS,
  TASKS_PORT,
  type TasksPort,
} from '@neusym/contract-tasks';
import { TIMERS_PORT, type TimersPort } from '@neusym/contract-timers';
import { TOOLS_PORT, type ToolDefinition, type ToolsPort } from '@neusym/contract-tools';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import scriptedModelDriver, { type ScriptedTurn } from '@neusym/driver-model-scripted';
import memoryQueueDriver from '@neusym/driver-queue-memory';
import memoryStoreDriver from '@neusym/driver-store-memory';
import envVaultDriver from '@neusym/driver-vault-env';
import budgetKit from '@neusym/kit-budget';
import evalsKit from '@neusym/kit-evals';
import harnessKit from '@neusym/kit-harness';
import injectionGuardKit from '@neusym/kit-injection-guard';
import schedulerKit from '@neusym/kit-scheduler';
import secretsKit from '@neusym/kit-secrets';
import tasksKit from '@neusym/kit-tasks';
import tenancyKit from '@neusym/kit-tenancy';
import toolGatewayKit from '@neusym/kit-tool-gateway';
import { EMPTY_CONFIG_SCHEMA, type DriverDefinition, type KitDefinition } from '@neusym/sdk';
import { createBaseplateHarness, FakeClock } from '@neusym/testkit';

function allowCompleteKit(): KitDefinition {
  return {
    manifest: {
      id: 'parallel-test-authority',
      version: '0.1.0',
      needs: { minLevel: 'review' },
      provides: [],
      requires: [],
      optional: [],
      owns: [],
      collections: [],
      runs: [],
      authorityFor: [POINT_TASK_COMPLETE],
      contributes: [
        { point: POINT_TASK_COMPLETE, kind: 'guard', stage: 'allow-complete', phase: 'authority' },
      ],
      events: { publishes: [], listens: [] },
      configSchema: EMPTY_CONFIG_SCHEMA,
    },
    contracts: { points: TASKS_POINTS },
    create() {
      return { guards: { 'allow-complete': async () => ({ decision: 'allow' }) } };
    },
  };
}

async function bootParallelHarness(opts: { turns: ScriptedTurn[]; maxParallelToolCalls?: number }) {
  const clock = new FakeClock(1_771_000_000_000);
  const harness = await createBaseplateHarness({
    level: 'draft',
    levelRules: [],
    clock,
    kits: [
      tenancyKit,
      secretsKit,
      injectionGuardKit,
      budgetKit,
      toolGatewayKit,
      tasksKit,
      harnessKit,
      evalsKit,
      schedulerKit,
      allowCompleteKit(),
    ],
    driverDefinitions: new Map<string, DriverDefinition>([
      ['store', memoryStoreDriver],
      ['bus', inprocBusDriver],
      ['vault', envVaultDriver],
      ['model', scriptedModelDriver],
      ['queue', memoryQueueDriver],
    ]),
    runtimeOverrides: {
      vault: { env: {} },
      model: {
        turns: opts.turns,
        prices: { inputUsdPerToken: 0.00001, outputUsdPerToken: 0.00002 },
      },
    },
    kitConfigs: {
      harness: { maxParallelToolCalls: opts.maxParallelToolCalls ?? 4 },
    },
    grants: { systemStore: ['tenancy'], contextIssuer: ['scheduler'] },
  });
  const ctx = harness.kernel.createContext({
    tenantId: 't-par',
    actorId: 'u1',
    traceId: 'trace-par-1',
  });
  return {
    harness,
    clock,
    ctx,
    tools: harness.kernel.requirePort<ToolsPort>(TOOLS_PORT),
    tasks: harness.kernel.requirePort<TasksPort>(TASKS_PORT),
    budget: harness.kernel.requirePort<BudgetPort>(BUDGET_PORT),
    evals: harness.kernel.requirePort<EvalsPort>(EVALS_PORT),
    scheduler: harness.kernel.requirePort<SchedulerPort>(SCHEDULER_PORT),
    timers: harness.kernel.requirePort<TimersPort>(TIMERS_PORT),
  };
}

describe('Step 4.3: parallel parallelSafe read tool calls in harness', () => {
  it('runs flagged parallelSafe reads concurrently while keeping observations in call order and recording callIds in evals', async () => {
    const world = await bootParallelHarness({
      maxParallelToolCalls: 4,
      turns: [
        {
          toolCalls: [
            { id: 'c1', toolName: 'fast.read', args: { id: 'first', delayMs: 30 } },
            { id: 'c2', toolName: 'fast.read', args: { id: 'second', delayMs: 5 } },
          ],
        },
        { text: 'Both reads complete.' },
      ],
    });
    try {
      const { harness, ctx, tools, tasks } = world;
      // Non-read tool cannot declare parallelSafe
      assert.throws(() => {
        tools.registerTool({
          name: 'bad.write',
          description: 'Invalid parallelSafe write',
          effect: 'draft',
          parallelSafe: true,
          inputSchema: { type: 'object', properties: {} },
          execute: () => ({ data: { ok: true } }),
        });
      }, /read-effect/);

      let inFlight = 0;
      let maxInFlight = 0;
      const tool: ToolDefinition = {
        name: 'fast.read',
        description: 'Concurrent read lookup',
        effect: 'read',
        parallelSafe: true,
        inputSchema: {
          type: 'object',
          properties: { id: { type: 'string' }, delayMs: { type: 'number' } },
          required: ['id', 'delayMs'],
        },
        async execute(args) {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((r) => setTimeout(r, Number(args.delayMs)));
          inFlight--;
          return { data: { id: args.id }, untrusted: false };
        },
      };
      tools.registerTool(tool);
      assert.equal(tools.getTool('fast.read')?.parallelSafe, true);

      const task = await tasks.createTask(ctx, { prompt: 'Fetch first and second.' });
      const done = await tasks.runTask(ctx, task.id);
      assert.equal(done.status, 'completed');
      assert.equal(maxInFlight, 2, 'both parallelSafe calls ran concurrently');

      const run = (await tasks.getLatestRunForTask(ctx, task.id))!;
      const obsIds = (run.checkpoint.observations ?? []).map((o) => o.id);
      assert.deepEqual(obsIds, ['c1', 'c2'], 'observations preserved in call order');

      const rec = await harness.store.get<{ calls: Array<{ callId?: string }> }>(
        ctx.tenantId,
        'eval_recordings',
        run.id
      );
      assert.ok(rec !== undefined);
      assert.equal(rec!.data.calls.length, 2);
      assert.deepEqual(
        rec!.data.calls.map((c) => c.callId).sort(),
        ['c1', 'c2']
      );
    } finally {
      await world.harness.stop();
    }
  });

  it('handles a five-call parallelSafe batch on a single budget scope without GUARD_COMMIT_CONFLICT denials', async () => {
    const world = await bootParallelHarness({
      maxParallelToolCalls: 4,
      turns: [
        {
          toolCalls: [
            { id: 'b1', toolName: 'item.get', args: { id: '1' } },
            { id: 'b2', toolName: 'item.get', args: { id: '2' } },
            { id: 'b3', toolName: 'item.get', args: { id: '3' } },
            { id: 'b4', toolName: 'item.get', args: { id: '4' } },
            { id: 'b5', toolName: 'item.get', args: { id: '5' } },
          ],
        },
        { text: 'All five fetched.' },
      ],
    });
    try {
      const { ctx, tools, tasks, budget } = world;
      tools.registerTool({
        name: 'item.get',
        description: 'Get item by id',
        effect: 'read',
        parallelSafe: true,
        inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        execute: async (args) => ({ data: { id: args.id }, untrusted: false }),
      });

      await budget.setScopeBudget(ctx, 'scope-par-5', { maxActions: 20, maxCostUsd: 1 });
      const task = await tasks.createTask(ctx, { prompt: 'Fetch 5 items.', scopeId: 'scope-par-5' });
      const done = await tasks.runTask(ctx, task.id);
      assert.equal(done.status, 'completed');

      const run = (await tasks.getLatestRunForTask(ctx, task.id))!;
      const obs = run.checkpoint.observations ?? [];
      assert.equal(obs.length, 5);
      assert.ok(obs.every((o) => o.status === 'ok'), `expected all 5 ok, got: ${JSON.stringify(obs)}`);
      assert.deepEqual(obs.map((o) => o.id), ['b1', 'b2', 'b3', 'b4', 'b5']);

      const ledger = (await budget.getScopeBudget(ctx, 'scope-par-5'))!;
      assert.equal(ledger.usedActions, 5);
    } finally {
      await world.harness.stop();
    }
  });

  it('does not run later calls twice when a parallelSafe tool unexpectedly returns wait', async () => {
    const world = await bootParallelHarness({
      maxParallelToolCalls: 4,
      turns: [
        {
          toolCalls: [
            { id: 'w1', toolName: 'maybe.wait', args: { key: 'first' } },
            { id: 'w2', toolName: 'side.count', args: { key: 'second' } },
          ],
        },
        { text: 'Resumed and finished cleanly.' },
      ],
    });
    try {
      const { harness, clock, ctx, tools, tasks, scheduler, timers } = world;
      let waitCallCount = 0;
      let secondCallCount = 0;
      let timerId: string | undefined;

      tools.registerTool({
        name: 'maybe.wait',
        description: 'Misflagged tool that waits once',
        effect: 'read',
        parallelSafe: true,
        inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
        async execute(_args, env) {
          waitCallCount++;
          if (waitCallCount === 1) {
            const timer = await scheduler.scheduleTimer(env.ctx, {
              delayMs: 1_000,
              taskId: env.ctx.taskId,
              purpose: 'parallel-wait',
            });
            timerId = timer.id;
            return { data: { waiting: true }, untrusted: false, wait: { kind: 'timer', ref: timer.id } };
          }
          return { data: { resumed: true }, untrusted: false };
        },
      });
      tools.registerTool({
        name: 'side.count',
        description: 'Counts how many times it ran',
        effect: 'read',
        parallelSafe: true,
        inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
        async execute(args) {
          secondCallCount++;
          return { data: { key: args.key, count: secondCallCount }, untrusted: false };
        },
      });

      const task = await tasks.createTask(ctx, { prompt: 'Run both.' });
      const parked = await tasks.runTask(ctx, task.id);
      assert.equal(parked.status, 'waiting');
      assert.ok(timerId !== undefined);
      assert.equal(secondCallCount, 1);

      clock.advance(1_000);
      await timers.fireDue();
      await harness.kernel.drainEvents(ctx.tenantId);

      const resumed = await tasks.runTask(ctx, task.id);
      assert.equal(resumed.status, 'completed');
      assert.equal(waitCallCount, 2, 'waiting call was re-invoked on resume');
      assert.equal(secondCallCount, 1, 'later parallel sibling was NOT executed a second time');
    } finally {
      await world.harness.stop();
    }
  });
});
