import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CODE_JOB_HANDLE_RELEASED,
  CODE_JOB_INPUT_INVALID,
  CODE_JOB_KIND_INVALID,
  CODE_JOB_KIND_TAKEN,
  CODE_JOB_REGISTRATION_CLOSED,
  JOBS_CONTRACT,
  JOBS_PORT,
  MAX_JOB_PAYLOAD_BYTES,
  jobQueueFor,
  type DeferredJob,
  type JobHandle,
  type JobRunner,
  type JobsPort,
} from '@neusym/contract-jobs';
import { QUEUE_CONTRACT, QUEUE_PORT, type QueueDriver, type QueueKitPort } from '@neusym/contract-queue';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { TASK_QUEUE, WORKERS_PORT, type WorkersPort } from '@neusym/contract-workers';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryQueueDriver from '@neusym/driver-queue-memory';
import memoryStoreDriver from '@neusym/driver-store-memory';
import tasksKit from '@neusym/kit-tasks';
import {
  EMPTY_CONFIG_SCHEMA,
  type DriverDefinition,
  type KitDefinition,
  type KitManifest,
  type RuntimeContext,
  type RuntimeHandles,
} from '@neusym/sdk';
import { createBaseplateHarness } from '@neusym/testkit';
import workerPoolKit from '../src/index.js';

const CHANGED = 'probe.changed';
const CHECK_POINT = 'jobs-probe.check';

const hasCode = (code: string) => (err: unknown) => (err as { code?: unknown } | undefined)?.code === code;

interface JobKitState {
  handles?: RuntimeHandles;
  handle?: JobHandle<unknown>;
  startError?: unknown;
  handlerCalls: number;
}

/**
 * A kit that registers `kind` when it starts, and whose `probe.changed` handler defers a job keyed
 * by the event payload's `key` (the payload's `payload` as the job's).
 */
function jobKit(
  id: string,
  kind: string | undefined,
  runner: JobRunner<unknown>,
  state: JobKitState,
  extra: Partial<KitManifest> = {}
): KitDefinition {
  return {
    manifest: {
      id,
      version: '0.1.0',
      needs: { minLevel: 'review' },
      provides: [],
      requires: [],
      optional: [JOBS_PORT],
      owns: [],
      collections: [],
      runs: [],
      contributes: [],
      events: { publishes: [CHANGED], listens: [CHANGED] },
      configSchema: EMPTY_CONFIG_SCHEMA,
      ...extra,
    },
    contracts: { ports: [JOBS_CONTRACT], events: [{ type: CHANGED }] },
    create(handles) {
      state.handles = handles;
      return {
        events: {
          [CHANGED]: async (ev, ctx) => {
            state.handlerCalls++;
            const p = ev.payload as { key: string; payload?: unknown; kit?: string };
            if (p.kit !== undefined && p.kit !== id) return;
            await state.handle!.defer(ctx, { key: p.key, payload: p.payload ?? {} });
          },
        },
        start() {
          if (kind === undefined) return;
          try {
            state.handle = handles.requirePort<JobsPort>(JOBS_PORT).registerRunner(kind, runner);
          } catch (err) {
            state.startError = err;
            throw err;
          }
        },
        stop() {
          state.handle?.release();
        },
      };
    },
  };
}

/** Requires `queue@1`, so it can put jobs on any queue (the forging case). */
function queueKit(capture: (h: RuntimeHandles) => void): KitDefinition {
  return {
    manifest: {
      id: 'queue-writer',
      version: '0.1.0',
      needs: { minLevel: 'review' },
      provides: [],
      requires: [QUEUE_PORT],
      optional: [],
      owns: [],
      collections: [],
      runs: [],
      contributes: [],
      events: { publishes: [], listens: [] },
      configSchema: EMPTY_CONFIG_SCHEMA,
    },
    contracts: { ports: [QUEUE_CONTRACT] },
    create(handles) {
      capture(handles);
      return {};
    },
  };
}

async function boot(kits: readonly KitDefinition[], workerConfig: Record<string, unknown> = {}) {
  const h = await createBaseplateHarness({
    level: 'review',
    driverDefinitions: new Map<string, DriverDefinition>([
      ['store', memoryStoreDriver],
      ['bus', inprocBusDriver],
      ['queue', memoryQueueDriver],
    ]),
    kits: [tasksKit, workerPoolKit, ...kits],
    grants: { contextIssuer: ['worker-pool'] },
    levelRules: [],
    kitConfigs: { 'worker-pool': { jobRetryAfterMs: 1_000, jobMaxRetryAfterMs: 4_000, ...workerConfig } },
  });
  return {
    h,
    workers: h.kernel.requirePort<WorkersPort>(WORKERS_PORT),
    queue: h.kernel.requirePort<QueueDriver>(QUEUE_PORT),
    tasks: h.kernel.requirePort<TasksPort>(TASKS_PORT),
  };
}

/** Commits `probe.changed` as `ctx`, the way a kit's change would. */
async function change(handles: RuntimeHandles, ctx: RuntimeContext, payload: Record<string, unknown>): Promise<void> {
  await handles.storeFor(ctx).commit({ events: [{ type: CHANGED, source: 'x', traceId: ctx.traceId, payload }] });
}

const newState = (): JobKitState => ({ handlerCalls: 0 });

describe('@neusym/kit-worker-pool jobs@1 (work kits defer out of their event handlers)', () => {
  it('runs a job a handler deferred, later, under the origin of the delivery that deferred it', async () => {
    const seen: { ctx: RuntimeContext; job: DeferredJob<unknown> }[] = [];
    const state = newState();
    const { h, workers, queue } = await boot([
      jobKit('probe', 'probe/work', async (ctx, job) => void seen.push({ ctx, job }), state),
    ]);
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1', sessionId: 'ses-1', capture: 'metadata' });
      await change(state.handles!, ctx, { key: 'k1', payload: { topic: 'a' } });
      const delivered = await h.kernel.drainEvents('t1');
      assert.equal(delivered.failed, 0);
      // The handler only deferred: nothing ran yet.
      assert.equal(state.handlerCalls, 1);
      assert.equal(seen.length, 0);
      const [queued] = await queue.listJobs(jobQueueFor('probe/work'));
      assert.deepEqual([queued?.tenantId, queued?.key, queued?.status], ['t1', '0:k1', 'ready']);
      // The queue holds what the job is, never what it carries.
      assert.deepEqual(queued?.payload, { kind: 'probe/work', key: 'k1' });

      const report = await workers.runPending();
      assert.equal(report.leased, 1);
      assert.deepEqual(report.outcomes, []);
      assert.deepEqual(
        report.jobOutcomes?.map((o) => [o.tenantId, o.kind, o.key, o.outcome, o.attempt]),
        [['t1', 'probe/work', 'k1', 'done', 1]]
      );
      assert.equal(seen.length, 1);
      const run = seen[0]!;
      assert.deepEqual(run.job.payload, { topic: 'a' });
      assert.deepEqual([run.job.kind, run.job.key, run.job.attempt], ['probe/work', 'k1', 1]);
      // Same tenant, actor, trace, session, capture and mode; the event's depth and cause.
      const [event] = await h.kernel.readEvents('t1', { types: [CHANGED] });
      assert.deepEqual(
        [run.ctx.tenantId, run.ctx.actorId, run.ctx.traceId, run.ctx.sessionId, run.ctx.capture, run.ctx.mode],
        ['t1', 'u1', ctx.traceId, 'ses-1', 'metadata', 'live']
      );
      assert.deepEqual([run.ctx.causationId, run.ctx.eventDepth], [event!.id, (event!.depth ?? 0) + 1]);
      assert.equal((await queue.listJobs(jobQueueFor('probe/work')))[0]?.status, 'done');
      assert.equal((await workers.runPending()).leased, 0);
    } finally {
      await h.stop();
    }
  });

  it('a failing runner never holds delivery: the job retries with backoff and is dead, and reported, after its attempts', async () => {
    let calls = 0;
    const state = newState();
    const { h, workers, queue } = await boot(
      [
        jobKit('probe', 'probe/work', async () => {
          calls++;
          throw new Error('embedding service unavailable');
        }, state),
      ],
      { jobMaxAttempts: 3 }
    );
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
      await change(state.handles!, ctx, { key: 'k1' });
      await change(state.handles!, ctx, { key: 'k2' });
      assert.equal((await h.kernel.drainEvents('t1')).failed, 0);
      assert.deepEqual(await h.kernel.listDeliveryFailures('t1'), []);

      const first = await workers.runPending({ limit: 1 });
      assert.deepEqual(first.jobOutcomes?.map((o) => [o.outcome, o.error]), [['retry', 'embedding service unavailable']]);
      const failedJob = (await queue.listJobs(jobQueueFor('probe/work'))).find((j) => j.id === first.jobOutcomes![0]!.jobId)!;
      // The first wait is between half and all of jobRetryAfterMs.
      const wait = failedJob.availableAtMs - h.clock.nowMs();
      assert.ok(wait >= 500 && wait <= 1_000, `wait ${wait}`);

      for (let i = 0; i < 10 && calls < 6; i++) {
        await workers.runPending({ refill: true });
        h.clock.advance(4_000);
      }
      const last = await workers.runPending();
      assert.equal(calls, 6, 'three attempts for each job');
      const jobs = await queue.listJobs(jobQueueFor('probe/work'));
      assert.deepEqual(jobs.map((j) => j.status), ['dead', 'dead']);
      assert.equal(last.leased, 0);
      // Still no delivery failure: the events were delivered when they were deferred.
      assert.deepEqual(await h.kernel.listDeliveryFailures('t1'), []);
    } finally {
      await h.stop();
    }
  });

  it('reports a job that died with its worker on the last attempt once, and drops its record', async () => {
    const state = newState();
    const { h, workers, queue } = await boot([jobKit('probe', 'probe/work', async () => {}, state)], {
      jobMaxAttempts: 1,
      leaseMs: 1_000,
    });
    try {
      await change(state.handles!, h.kernel.createContext({ tenantId: 't1', actorId: 'u1' }), { key: 'k1' });
      await h.kernel.drainEvents('t1');
      // A worker takes the job and dies without answering.
      assert.equal((await queue.lease(jobQueueFor('probe/work'), { workerId: 'crashed', limit: 1, leaseMs: 1_000 })).length, 1);
      h.clock.advance(2_000);
      const report = await workers.runPending();
      assert.deepEqual(report.jobOutcomes?.map((o) => [o.key, o.outcome]), [['k1', 'gave_up']]);
      assert.equal((await queue.listJobs(jobQueueFor('probe/work')))[0]?.status, 'dead');
      assert.equal((await workers.runPending()).jobOutcomes, undefined, 'reported once');
    } finally {
      await h.stop();
    }
  });

  it('keeps at most two open jobs per key: a change made while one runs is picked up by the one behind it', async () => {
    const state = newState();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const runs: unknown[] = [];
    const { h, workers, queue } = await boot([
      jobKit('probe', 'probe/work', async (_ctx, job) => {
        runs.push(job.payload);
        if (runs.length === 1) await gate;
      }, state),
    ]);
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
      await change(state.handles!, ctx, { key: 'k', payload: { n: 1 } });
      await change(state.handles!, ctx, { key: 'k', payload: { n: 2 } });
      await h.kernel.drainEvents('t1');
      // The second change was absorbed by the job that had not started.
      assert.equal((await queue.listJobs(jobQueueFor('probe/work'))).length, 1);

      const running = workers.runPending({ limit: 1 });
      for (let i = 0; i < 50 && runs.length === 0; i++) await new Promise((resolve) => setImmediate(resolve));
      assert.equal(runs.length, 1);
      // Changes while it runs: one job waits behind it, the rest are absorbed by that one.
      await change(state.handles!, ctx, { key: 'k', payload: { n: 3 } });
      await change(state.handles!, ctx, { key: 'k', payload: { n: 4 } });
      await h.kernel.drainEvents('t1');
      const open = (await queue.listJobs(jobQueueFor('probe/work'))).filter((j) => j.status === 'ready' || j.status === 'leased');
      assert.deepEqual(open.map((j) => [j.key, j.status]).sort(), [['0:k', 'leased'], ['1:k', 'ready']]);
      // The waiting job does not run beside the running one.
      const beside = await workers.runPending();
      assert.deepEqual(beside.jobOutcomes?.map((o) => o.outcome), ['requeued']);
      release();
      await running;
      h.clock.advance(1_000);
      const after = await workers.runPending();
      assert.deepEqual(after.jobOutcomes?.map((o) => o.outcome), ['done']);
      assert.deepEqual(runs, [{ n: 1 }, { n: 3 }]);
      assert.equal((await workers.runPending()).leased, 0);
    } finally {
      release();
      await h.stop();
    }
  });

  it('runs a job deferred in shadow or simulation mode in that mode, never wider', async () => {
    const modes: string[] = [];
    const state = newState();
    const { h, workers } = await boot([jobKit('probe', 'probe/work', async (ctx) => void modes.push(ctx.mode), state)]);
    try {
      await change(state.handles!, h.kernel.createContext({ tenantId: 't1', mode: 'shadow' }), { key: 'a' });
      await change(state.handles!, h.kernel.createContext({ tenantId: 't1', mode: 'simulation' }), { key: 'b' });
      await h.kernel.drainEvents('t1');
      await workers.runPending({ refill: true });
      assert.deepEqual(modes.sort(), ['shadow', 'simulation']);
      // A copy of non-live work cannot be widened back to live to defer.
      const shadow = h.kernel.createContext({ tenantId: 't1', mode: 'shadow' });
      await assert.rejects(state.handle!.defer({ ...shadow, mode: 'live' }, { key: 'c', payload: {} }), hasCode('CONTEXT_MODE_WIDENED'));
    } finally {
      await h.stop();
    }
  });

  it('takes the origin from the checked context only: spoofed actors, tenants and hand-made contexts are refused, the payload changes nothing', async () => {
    const seen: RuntimeContext[] = [];
    const state = newState();
    const { h, workers, queue } = await boot([jobKit('probe', 'probe/work', async (ctx) => void seen.push(ctx), state)]);
    try {
      const alice = h.kernel.createContext({ tenantId: 't1', actorId: 'alice' });
      await assert.rejects(state.handle!.defer({ ...alice, actorId: 'bob' }, { key: 'k', payload: {} }), hasCode('CONTEXT_ACTOR_MISMATCH'));
      await assert.rejects(state.handle!.defer({ ...alice, tenantId: 't2' }, { key: 'k', payload: {} }), hasCode('CONTEXT_TENANT_MISMATCH'));
      await assert.rejects(
        state.handle!.defer({ tenantId: 't1', actorId: 'bob', traceId: 'tr', mode: 'live' } as unknown as RuntimeContext, { key: 'k', payload: {} }),
        hasCode('CONTEXT_NOT_ISSUED')
      );
      const quiet = h.kernel.createContext({ tenantId: 't1', actorId: 'alice', capture: 'metadata' });
      await assert.rejects(state.handle!.defer({ ...quiet, capture: 'content' }, { key: 'k', payload: {} }), hasCode('CONTEXT_CAPTURE_WIDENED'));
      assert.equal((await queue.listJobs(jobQueueFor('probe/work'))).length, 0, 'nothing kept for a refused context');

      // What the payload says about who or where is just data.
      await state.handle!.defer(alice, {
        key: 'k',
        payload: { actorId: 'bob', tenantId: 't2', origin: { actorId: 'bob', mode: 'live' } },
      });
      await workers.runPending();
      assert.deepEqual([seen[0]?.tenantId, seen[0]?.actorId], ['t1', 'alice']);
    } finally {
      await h.stop();
    }
  });

  it('never runs a job put on a kind\'s queue some other way: a forged origin gets no context', async () => {
    let writer!: RuntimeHandles;
    let calls = 0;
    const state = newState();
    const { h, workers, queue } = await boot([jobKit('probe', 'probe/work', async () => void calls++, state), queueKit((x) => (writer = x))]);
    try {
      const mallory = h.kernel.createContext({ tenantId: 't1', actorId: 'mallory' });
      await writer.requirePort<QueueKitPort>(QUEUE_PORT).enqueue(mallory, {
        tenantId: 't1',
        queue: jobQueueFor('probe/work'),
        key: '0:k',
        payload: { kind: 'probe/work', key: 'k', payload: {}, origin: { traceId: 'x', depth: 0, mode: 'live', actorId: 'admin' } },
        maxAttempts: 2,
      });
      const first = await workers.runPending();
      assert.deepEqual(first.jobOutcomes?.map((o) => o.outcome), ['retry']);
      assert.match(first.jobOutcomes![0]!.error ?? '', /no jobs@1 record/);
      h.clock.advance(4_000);
      const second = await workers.runPending();
      assert.deepEqual(second.jobOutcomes?.map((o) => o.outcome), ['gave_up']);
      assert.equal(calls, 0);
      assert.equal((await queue.listJobs(jobQueueFor('probe/work')))[0]?.status, 'dead');
    } finally {
      await h.stop();
    }
  });

  it('a kind is registered once, by a kit that starts with the workspace; the port has no other way in', async () => {
    const first = newState();
    const squatter = newState();
    await assert.rejects(
      boot([jobKit('probe', 'probe/work', async () => {}, first), jobKit('squatter', 'probe/work', async () => {}, squatter)]),
      hasCode(CODE_JOB_KIND_TAKEN)
    );
    const bad = newState();
    await assert.rejects(boot([jobKit('probe', 'Probe Work', async () => {}, bad)]), hasCode(CODE_JOB_KIND_INVALID));

    const state = newState();
    const { h, workers } = await boot([jobKit('probe', 'probe/work', async () => {}, state)]);
    try {
      const jobs = state.handles!.requirePort<JobsPort>(JOBS_PORT);
      // Deferring goes through a handle only: the port itself defers nothing.
      assert.deepEqual(Object.keys(jobs), ['registerRunner']);
      // Before any work runs, another kind may still be wired (the boot is the host's setup)...
      jobs.registerRunner('probe/other', async () => {}).release();
      // ...after, never: a kit cannot register at a time of its choosing.
      await workers.runPending();
      assert.throws(() => jobs.registerRunner('probe/late', async () => {}), hasCode(CODE_JOB_REGISTRATION_CLOSED));

      // A released handle defers nothing.
      const ctx = h.kernel.createContext({ tenantId: 't1' });
      state.handle!.release();
      state.handle!.release();
      await assert.rejects(state.handle!.defer(ctx, { key: 'k', payload: {} }), hasCode(CODE_JOB_HANDLE_RELEASED));
    } finally {
      await h.stop();
    }
  });

  it('a handle defers nothing once its kit or the worker pool stopped', async () => {
    const state = newState();
    const { h } = await boot([jobKit('probe', 'probe/work', async () => {}, state)]);
    const ctx = h.kernel.createContext({ tenantId: 't1' });
    await state.handle!.defer(ctx, { key: 'k', payload: {} });
    await h.stop();
    await assert.rejects(state.handle!.defer(ctx, { key: 'k2', payload: {} }), hasCode(CODE_JOB_HANDLE_RELEASED));
    assert.throws(
      () => state.handles!.requirePort<JobsPort>(JOBS_PORT).registerRunner('probe/again', async () => {}),
      hasCode(CODE_JOB_REGISTRATION_CLOSED)
    );
  });

  it('bounds keys and payloads', async () => {
    const state = newState();
    const { h, queue } = await boot([jobKit('probe', 'probe/work', async () => {}, state)]);
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1' });
      const invalid = hasCode(CODE_JOB_INPUT_INVALID);
      await assert.rejects(state.handle!.defer(ctx, { key: '', payload: {} }), invalid);
      await assert.rejects(state.handle!.defer(ctx, { key: 'k'.repeat(201), payload: {} }), invalid);
      await assert.rejects(state.handle!.defer(ctx, { key: 'k', payload: 'x'.repeat(MAX_JOB_PAYLOAD_BYTES) }), invalid);
      await assert.rejects(state.handle!.defer(ctx, { key: 'k', payload: undefined }), invalid);
      const cyclic: Record<string, unknown> = {};
      cyclic.self = cyclic;
      await assert.rejects(state.handle!.defer(ctx, { key: 'k', payload: cyclic }), invalid);
      assert.equal((await queue.listJobs(jobQueueFor('probe/work'))).length, 0);
      await state.handle!.defer(ctx, { key: 'k'.repeat(200), payload: 'x'.repeat(MAX_JOB_PAYLOAD_BYTES - 2) });
    } finally {
      await h.stop();
    }
  });

  it("a guard's Phase 1 cannot defer: it writes", async () => {
    let guardError: unknown;
    const state = newState();
    const pointKit: KitDefinition = {
      manifest: {
        id: 'point-owner',
        version: '0.1.0',
        needs: { minLevel: 'review' },
        provides: [],
        requires: [],
        optional: [],
        owns: [],
        collections: [],
        runs: [CHECK_POINT],
        contributes: [],
        events: { publishes: [], listens: [] },
        configSchema: EMPTY_CONFIG_SCHEMA,
      },
      contracts: { points: [{ point: CHECK_POINT, phases: { guard: ['only'] } }] },
      create: () => ({}),
    };
    const guarded: KitDefinition = {
      ...jobKit('probe', 'probe/work', async () => {}, state, {
        contributes: [{ point: CHECK_POINT, kind: 'guard', stage: 'defer', phase: 'only' }],
      }),
    };
    const create = guarded.create;
    const withGuard: KitDefinition = {
      ...guarded,
      async create(handles, config) {
        const instance = await create(handles, config);
        return {
          ...instance,
          guards: {
            defer: async ({ ctx }: { ctx: RuntimeContext }) => {
              try {
                await state.handle!.defer(ctx, { key: 'k', payload: {} });
              } catch (err) {
                guardError = err;
              }
              return { decision: 'abstain' };
            },
          },
        };
      },
    };
    const { h, queue } = await boot([pointKit, withGuard]);
    try {
      await h.kernel.runGuards(CHECK_POINT, h.kernel.createContext({ tenantId: 't1' }), {});
      assert.equal((guardError as { code?: unknown } | undefined)?.code, 'PHASE1_WRITE_FORBIDDEN');
      assert.equal((await queue.listJobs(jobQueueFor('probe/work'))).length, 0);
    } finally {
      await h.stop();
    }
  });

  it('only: "jobs" runs deferred jobs and never tasks; only: "tasks" the other way round', async () => {
    let jobRuns = 0;
    const state = newState();
    const { h, workers, tasks, queue } = await boot([jobKit('probe', 'probe/work', async () => void jobRuns++, state)]);
    try {
      tasks.registerExecutor(async (ctx, task) => (await tasks.completeTask(ctx, task.id, { output: 'done' })).task);
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
      await tasks.createTask(ctx, { prompt: 'p' });
      await change(state.handles!, ctx, { key: 'k' });
      await h.kernel.drainEvents('t1');

      const jobsOnly = await workers.runPending({ only: 'jobs', refill: true });
      assert.deepEqual([jobsOnly.leased, jobsOnly.outcomes.length, jobRuns], [1, 0, 1]);
      assert.equal((await queue.listJobs(TASK_QUEUE))[0]?.status, 'ready');
      await change(state.handles!, ctx, { key: 'k2' });
      await h.kernel.drainEvents('t1');
      const tasksOnly = await workers.runPending({ only: 'tasks', refill: true });
      assert.deepEqual([tasksOnly.leased, tasksOnly.outcomes.length, tasksOnly.jobOutcomes, jobRuns], [1, 1, undefined, 1]);
      await assert.rejects(workers.runPending({ only: 'jobs', role: 'x' }), /cannot be combined/);
      // Both by default.
      assert.equal((await workers.runPending()).jobOutcomes?.length, 1);
    } finally {
      await h.stop();
    }
  });
});
