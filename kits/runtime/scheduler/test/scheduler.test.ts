import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BUDGET_CONTRACT, BUDGET_PORT } from '@neusym/contract-budget';
import { QUEUE_PORT, type QueueDriver } from '@neusym/contract-queue';
import {
  buildSchedulerContractCases,
  EVENT_SCHEDULE_TICK,
  SCHEDULER_PORT,
  TIMER_SIGNAL_KIND,
  type ScheduleTickPayload,
  type SchedulerPort,
} from '@neusym/contract-scheduler';
import { EVENT_SIGNAL_RESOLVED, TASKS_PORT, type SignalResolvedPayload, type TasksPort } from '@neusym/contract-tasks';
import { TIMERS_PORT, type TimersPort } from '@neusym/contract-timers';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryQueueDriver from '@neusym/driver-queue-memory';
import memoryStoreDriver from '@neusym/driver-store-memory';
import tasksKit from '@neusym/kit-tasks';
import { EMPTY_CONFIG_SCHEMA, type DriverDefinition, type KitDefinition } from '@neusym/sdk';
import { createBaseplateHarness } from '@neusym/testkit';
import schedulerKit, { TIMER_QUEUE } from '../src/index.js';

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
  opts: { budget?: boolean; grant?: boolean; queue?: DriverDefinition; config?: Record<string, unknown> } = {}
) {
  const h = await createBaseplateHarness({
    level: 'review',
    driverDefinitions: new Map<string, DriverDefinition>([
      ['store', memoryStoreDriver],
      ['bus', inprocBusDriver],
      ['queue', opts.queue ?? memoryQueueDriver],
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

interface Faults {
  complete?: boolean;
  fail?: boolean;
  enqueue?: boolean;
  /** Runs after a successful enqueue, before it returns (to lease a job before its record is stored). */
  afterEnqueue?: (() => Promise<void>) | undefined;
}

/** The memory queue with its members replaced while `faults` says so (to lose a call at a given point). */
function faultyQueue(faults: Faults): DriverDefinition<QueueDriver> {
  return {
    ...(memoryQueueDriver as DriverDefinition<QueueDriver>),
    async create(env, config) {
      const inner = await (memoryQueueDriver as DriverDefinition<QueueDriver>).create(env, config);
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
        enqueue: async (input) => {
          if (faults.enqueue) refuse('enqueue');
          const result = await inner.enqueue(input);
          await faults.afterEnqueue?.();
          return result;
        },
      };
    },
  };
}

const ticksOf = async (h: Awaited<ReturnType<typeof boot>>['h'], tenantId: string): Promise<number[]> =>
  (await h.kernel.readEvents(tenantId, { types: [EVENT_SCHEDULE_TICK] })).map((e) => (e.payload as ScheduleTickPayload).tickCount);

describe('@neusym/kit-scheduler', () => {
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

  it('fires a timer that continues another as deep in its event chain as that one, however many follow', async () => {
    const { h, scheduler, timers } = await boot();
    try {
      const firedDepth = async (ref: string) =>
        (await h.kernel.readEvents('t1', { types: [EVENT_SIGNAL_RESOLVED] })).find(
          (e) => (e.payload as SignalResolvedPayload).ref === ref
        )?.depth;
      const at = (eventDepth: number) => h.kernel.createContext({ tenantId: 't1', actorId: 'p1', eventDepth });
      // Each round sets the next timer from the firing of the last, two hops below it.
      const rounds = async (name: string, follow: boolean) => {
        const depths: (number | undefined)[] = [];
        for (let n = 1, depth = 1; n <= 4; n++) {
          await scheduler.scheduleTimer(at(depth), { id: `${name}:${n}`, delayMs: 10, ...(follow && n > 1 ? { continues: `${name}:${n - 1}` } : {}) });
          h.clock.advance(10);
          await timers.fireDue();
          depths.push(await firedDepth(`${name}:${n}`));
          depth = depths.at(-1)! + 1;
        }
        return depths;
      };
      assert.deepEqual(await rounds('alone', false), [2, 4, 6, 8]);
      assert.deepEqual(await rounds('following', true), [2, 2, 2, 2]);

      // Never deeper than the context that sets it, and an earlier timer that is gone changes nothing.
      await scheduler.scheduleTimer(at(0), { id: 'shallower', delayMs: 10, continues: 'following:4' });
      await scheduler.scheduleTimer(at(3), { id: 'no-earlier', delayMs: 10, continues: 'never-scheduled' });
      h.clock.advance(10);
      await timers.fireDue();
      assert.equal(await firedDepth('shallower'), 1);
      assert.equal(await firedDepth('no-earlier'), 4);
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
    const faults: Faults = {};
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
    const faults: Faults = {};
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

  it('leaves no scheduled timer behind when the queue refuses its job, and still fires one whose job came first', async () => {
    const faults: Faults = {};
    const { h, scheduler, timers } = await boot([], { queue: faultyQueue(faults) });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1' });
      faults.enqueue = true;
      await assert.rejects(scheduler.scheduleTimer(ctx, { id: 'reminder', delayMs: 1_000 }), /queue enqueue unavailable/);
      await assert.rejects(scheduler.scheduleTimer(ctx, { delayMs: 1_000 }), /queue enqueue unavailable/);
      assert.deepEqual(await scheduler.listTimers(ctx), [], 'no timer is stored that no job would ever fire');
      faults.enqueue = false;

      // Scheduling again works, and the timer fires.
      await scheduler.scheduleTimer(ctx, { id: 'reminder', delayMs: 1_000 });
      h.clock.advance(1_000);
      assert.deepEqual((await timers.fireDue()).outcomes.map((o) => [o.timerId, o.outcome]), [['reminder', 'fired']]);

      // A job that is leased before its timer's record is stored is tried again, and then fires.
      const early: string[] = [];
      faults.afterEnqueue = async () => {
        faults.afterEnqueue = undefined;
        early.push(...(await timers.fireDue()).outcomes.map((o) => o.outcome));
      };
      await scheduler.scheduleTimer(ctx, { id: 'now', delayMs: 0 });
      assert.deepEqual(early, ['retry']);
      h.clock.advance(1_000);
      assert.deepEqual((await timers.fireDue()).outcomes.map((o) => [o.timerId, o.outcome]), [['now', 'fired']]);
    } finally {
      await h.stop();
    }
  });

  it('gives a scheduled timer whose job died a new job, with a growing wait, and lets a job without a timer go', async () => {
    const { h, scheduler, timers } = await boot([], { config: { maxAttempts: 1, retryAfterMs: 1_000 } });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1' });
      const queue = h.kernel.requirePort<QueueDriver>(QUEUE_PORT);
      await scheduler.scheduleTimer(ctx, { id: 'expiry', delayMs: 1_000, purpose: 'approval-expiry' });
      h.clock.advance(1_000);

      // A firer takes the job and dies with it on its last attempt: the next call finds it dead.
      assert.equal((await queue.lease(TIMER_QUEUE, { workerId: 'crashed', limit: 1, leaseMs: 10 })).length, 1);
      h.clock.advance(20);
      assert.equal((await timers.fireDue()).leased, 0);
      assert.equal((await queue.listJobs(TIMER_QUEUE, { status: 'dead' })).length, 1);
      assert.equal((await scheduler.getTimer(ctx, 'expiry'))?.status, 'scheduled');
      const revived = (await queue.listJobs(TIMER_QUEUE, { status: 'ready' })).filter((j) => j.key === 'expiry');
      assert.equal(revived.length, 1, 'the timer has a job again');
      assert.equal(revived[0]!.availableAtMs, ctx.nowMs() + 2_000, 'after the first death it waits 2 x retryAfterMs');

      // It dies again: the wait doubles.
      h.clock.advance(2_000);
      assert.equal((await queue.lease(TIMER_QUEUE, { workerId: 'crashed', limit: 1, leaseMs: 10 })).length, 1);
      h.clock.advance(20);
      await timers.fireDue();
      const again = (await queue.listJobs(TIMER_QUEUE, { status: 'ready' })).filter((j) => j.key === 'expiry');
      assert.equal(again[0]!.availableAtMs, ctx.nowMs() + 4_000);

      // This time it fires; the dead jobs are never revived again.
      h.clock.advance(4_000);
      assert.deepEqual((await timers.fireDue()).outcomes.map((o) => [o.timerId, o.outcome]), [['expiry', 'fired']]);
      h.clock.advance(60_000);
      assert.equal((await timers.fireDue()).leased, 0);

      // A job whose timer was never stored (its schedule call failed) dies and is let go.
      await queue.enqueue({ tenantId: 'tenant-a', queue: TIMER_QUEUE, key: 'ghost', payload: { timerId: 'ghost' }, maxAttempts: 1 });
      assert.deepEqual((await timers.fireDue()).outcomes.map((o) => [o.timerId, o.outcome]), [['ghost', 'retry']]);
      h.clock.advance(60_000);
      assert.equal((await timers.fireDue()).leased, 0);
      assert.equal((await queue.listJobs(TIMER_QUEUE, { status: 'ready' })).length, 0);
      assert.equal(await scheduler.getTimer(ctx, 'ghost'), undefined);
    } finally {
      await h.stop();
    }
  });
});
