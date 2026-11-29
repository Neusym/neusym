import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BUDGET_CONTRACT, BUDGET_PORT } from '@nsym/contract-budget';
import type { QueueEngine } from '@nsym/contract-queue';
import {
  buildSchedulerContractCases,
  EVENT_SCHEDULE_TICK,
  SCHEDULER_PORT,
  TIMER_SIGNAL_KIND,
  type ScheduleTickPayload,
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

async function boot(
  extraKits: readonly KitDefinition[] = [],
  opts: { budget?: boolean; grant?: boolean; queue?: EngineDefinition; config?: Record<string, unknown> } = {}
) {
  const h = await createBaseplateHarness({
    level: 'review',
    engineDefinitions: new Map<string, EngineDefinition>([
      ['store', memoryStoreEngine],
      ['bus', inprocBusEngine],
      ['queue', opts.queue ?? memoryQueueEngine],
    ]),
    kits: [schedulerKit, ...(opts.budget === false ? [] : [stubBudgetKit]), ...extraKits],
    ...(opts.grant === false ? {} : { grants: { contextIssuer: ['scheduler'] } }),
    ...(opts.config !== undefined ? { kitConfigs: { scheduler: opts.config } } : {}),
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

/** The memory queue with its members replaced while `faults` says so (to lose a call at a given point). */
function faultyQueue(faults: { complete?: boolean; fail?: boolean; enqueue?: boolean }): EngineDefinition<QueueEngine> {
  return {
    ...(memoryQueueEngine as EngineDefinition<QueueEngine>),
    async create(env, config) {
      const inner = await (memoryQueueEngine as EngineDefinition<QueueEngine>).create(env, config);
      const refuse = (member: string): never => {
        throw new Error(`queue ${member} unavailable`);
      };
      return {
        ...inner,
        lease: (queue, options) => inner.lease(queue, options),
        listJobs: (queue, filter) => inner.listJobs(queue, filter),
        listAllJobs: (queue, filter) => inner.listAllJobs(queue, filter),
        getJob: (tenantId, jobId) => inner.getJob(tenantId, jobId),
        heartbeat: (lease, leaseMs) => inner.heartbeat(lease, leaseMs),
        complete: async (lease) => (faults.complete ? refuse('complete') : inner.complete(lease)),
        fail: async (lease, options) => (faults.fail ? refuse('fail') : inner.fail(lease, options)),
        enqueue: async (input) => (faults.enqueue ? refuse('enqueue') : inner.enqueue(input)),
      };
    },
  };
}

const ticksOf = async (h: Awaited<ReturnType<typeof boot>>['h'], tenantId: string): Promise<number[]> =>
  (await h.kernel.readEvents(tenantId, { types: [EVENT_SCHEDULE_TICK] })).map((e) => (e.payload as ScheduleTickPayload).tickCount);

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

  it('a repeating schedule never ticks early, even when its job comes back before the next tick is due', async () => {
    const faults: { complete?: boolean; fail?: boolean; enqueue?: boolean } = {};
    const { h, scheduler, timers } = await boot([], { queue: faultyQueue(faults), config: { leaseMs: 100 } });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1' });
      const start = ctx.nowMs();
      await scheduler.scheduleTimer(ctx, { id: 'every-second', delayMs: 1_000, intervalMs: 1_000 });
      h.clock.advance(1_000);
      // The job cannot be answered after the first tick: it stays leased and comes back once its
      // lease runs out, long before the next tick is due.
      faults.complete = true;
      faults.fail = true;
      assert.deepEqual((await timers.fireDue()).outcomes.map((o) => o.outcome), ['fired']);
      faults.complete = false;
      faults.fail = false;
      h.clock.advance(200);
      await timers.fireDue();
      assert.deepEqual(await ticksOf(h, 'tenant-a'), [1], 'no second tick 200ms after the first');
      assert.equal((await scheduler.getTimer(ctx, 'every-second'))?.dueAtMs, start + 2_000);

      h.clock.advance(800);
      assert.deepEqual((await timers.fireDue()).outcomes.map((o) => o.outcome), ['fired']);
      assert.deepEqual(await ticksOf(h, 'tenant-a'), [1, 2]);
    } finally {
      await h.stop();
    }
  });

  it('a repeating schedule keeps its job when the queue refuses a new one after a tick', async () => {
    const faults: { complete?: boolean; fail?: boolean; enqueue?: boolean } = {};
    const { h, scheduler, timers } = await boot([], { queue: faultyQueue(faults) });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1' });
      await scheduler.scheduleTimer(ctx, { id: 'hourly', delayMs: 1_000, intervalMs: 1_000, maxTicks: 3 });
      faults.enqueue = true;
      for (let tick = 1; tick <= 3; tick++) {
        h.clock.advance(1_000);
        assert.deepEqual((await timers.fireDue()).outcomes.map((o) => o.outcome), ['fired'], `tick ${tick}`);
      }
      assert.deepEqual(await ticksOf(h, 'tenant-a'), [1, 2, 3]);
      assert.equal((await scheduler.getTimer(ctx, 'hourly'))?.status, 'fired');
      h.clock.advance(5_000);
      assert.equal((await timers.fireDue()).leased, 0, 'a finished schedule leaves no job behind');
    } finally {
      await h.stop();
    }
  });
});
