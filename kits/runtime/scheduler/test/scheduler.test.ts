import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BUDGET_CONTRACT, BUDGET_PORT } from '@nsym/contract-budget';
import {
  buildSchedulerContractCases,
  SCHEDULER_PORT,
  TIMER_SIGNAL_KIND,
  type SchedulerPort,
} from '@nsym/contract-scheduler';
import { EVENT_SIGNAL_RESOLVED, TASKS_PORT, type SignalResolvedPayload, type TasksPort } from '@nsym/contract-tasks';
import { TIMERS_PORT, type TimersPort } from '@nsym/contract-timers';
import inprocBusEngine from '@nsym/engine-bus-inproc';
import memoryQueueEngine from '@nsym/engine-queue-memory';
import memoryStoreEngine from '@nsym/engine-store-memory';
import tasksKit from '@nsym/kit-tasks';
import { EMPTY_CONFIG_SCHEMA, type EngineDefinition, type KitDefinition } from '@nsym/sdk';
import { createBaseplateHarness } from '@nsym/testkit';
import schedulerKit from '../src/index.js';

/** Provides budget@1 (Z10 needs a provider next to the scheduler); the scheduler never calls it. */
const stubBudgetKit: KitDefinition = {
  manifest: {
    id: 'stub-budget',
    version: '0.1.0',
    needs: { minLevel: 'review' },
    provides: [BUDGET_PORT],
    requires: [],
    optional: [],
    owns: [],
    collections: [],
    runs: [],
    contributes: [],
    events: { publishes: [], listens: [] },
    configSchema: EMPTY_CONFIG_SCHEMA,
  },
  contracts: { ports: [BUDGET_CONTRACT] },
  create: () => ({ ports: { [BUDGET_PORT]: {} } }),
};

async function boot(extraKits: readonly KitDefinition[] = [], opts: { budget?: boolean; grant?: boolean } = {}) {
  const h = await createBaseplateHarness({
    level: 'review',
    engineDefinitions: new Map<string, EngineDefinition>([
      ['store', memoryStoreEngine],
      ['bus', inprocBusEngine],
      ['queue', memoryQueueEngine],
    ]),
    kits: [schedulerKit, ...(opts.budget === false ? [] : [stubBudgetKit]), ...extraKits],
    ...(opts.grant === false ? {} : { grants: { contextIssuer: ['scheduler'] } }),
    levelRules: [],
  });
  return {
    h,
    scheduler: h.kernel.requirePort<SchedulerPort>(SCHEDULER_PORT),
    timers: h.kernel.requirePort<TimersPort>(TIMERS_PORT),
    signals: async (tenantId: string) =>
      (await h.kernel.readEvents(tenantId, { types: [EVENT_SIGNAL_RESOLVED] })).map((e) => e.payload as SignalResolvedPayload),
  };
}

describe('@nsym/kit-scheduler', () => {
  for (const tc of buildSchedulerContractCases(async () => {
    const { h, scheduler, timers, signals } = await boot();
    return {
      scheduler,
      ctx: h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1' }),
      otherTenantCtx: h.kernel.createContext({ tenantId: 'tenant-b', actorId: 'agent-2' }),
      advance: (ms) => h.clock.advance(ms),
      fireDue: async () => (await timers.fireDue()).outcomes.filter((o) => o.outcome === 'fired').length,
      signals,
      cleanup: () => h.stop(),
    };
  })) {
    it(`scheduler@1 contract: ${tc.name}`, () => tc.run());
  }

  it('Z10: refuses a workspace that binds the scheduler without a budget, and one that does not grant it contexts', async () => {
    await assert.rejects(() => boot([], { budget: false }), /Z10|budget@1/);
    await assert.rejects(() => boot([], { grant: false }), /contextIssuer/);
  });

  it('wakes the task parked on a timer when the timer fires, in the trace the timer was scheduled in', async () => {
    const { h, scheduler, timers } = await boot([tasksKit]);
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1' });
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const task = await tasks.createTask(ctx, { prompt: 'Check again in an hour' });
      await tasks.transitionTask(ctx, task.id, 'running');
      const timer = await scheduler.scheduleTimer(ctx, { delayMs: 3_600_000, taskId: task.id, purpose: 'recheck' });
      await tasks.transitionTask(ctx, task.id, 'waiting', { waitingFor: { kind: TIMER_SIGNAL_KIND, ref: timer.id } });

      h.clock.advance(3_599_999);
      assert.equal((await timers.fireDue()).leased, 0);
      h.clock.advance(1);
      const report = await timers.fireDue();
      assert.deepEqual(report.outcomes, [{ tenantId: 'tenant-a', timerId: timer.id, outcome: 'fired' }]);
      await h.kernel.drainEvents('tenant-a');

      const woken = await tasks.getTask(ctx, task.id);
      assert.equal(woken?.status, 'queued');
      assert.deepEqual(
        { kind: woken?.signal?.kind, ref: woken?.signal?.ref, outcome: woken?.signal?.outcome },
        { kind: 'timer', ref: timer.id, outcome: 'fired' }
      );
      // Time resolved it, so no one is its resolver; it continues the trace it was scheduled in.
      assert.equal(woken?.signal?.resolvedBy, undefined);
      const [fired] = await h.kernel.readEvents('tenant-a', { types: [EVENT_SIGNAL_RESOLVED] });
      assert.equal(fired?.traceId, ctx.traceId);
      // contract review #19: and it acts for the actor who scheduled it, whose revoked scopes stop it.
      assert.equal(fired?.actorId, 'agent-1');
      assert.equal((fired?.payload as { byClock?: boolean }).byClock, true);
    } finally {
      await h.stop();
    }
  });

  it('fires a timer whose job failed on a later call, once, and lists timers by status and task', async () => {
    const { h, scheduler, timers } = await boot();
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1' });
      const a = await scheduler.scheduleTimer(ctx, { delayMs: 10, taskId: 'task-1' });
      const b = await scheduler.scheduleTimer(ctx, { delayMs: 20, taskId: 'task-2' });
      // Scheduling an existing id again does not add a second job: still one firing each.
      await scheduler.scheduleTimer(ctx, { id: a.id, delayMs: 10 });
      h.clock.advance(20);
      const report = await timers.fireDue();
      assert.equal(report.leased, 2);
      assert.deepEqual(report.outcomes.map((o) => [o.timerId, o.outcome]), [[a.id, 'fired'], [b.id, 'fired']]);
      assert.equal((await timers.fireDue()).leased, 0);
      assert.deepEqual((await scheduler.listTimers(ctx, { taskId: 'task-2' })).map((t) => t.id), [b.id]);
      assert.deepEqual((await scheduler.listTimers(ctx)).map((t) => t.status), ['fired', 'fired']);
      assert.equal((await scheduler.getTimer(ctx, a.id)) && 'origin' in (await scheduler.getTimer(ctx, a.id))!, false);
    } finally {
      await h.stop();
    }
  });
});
