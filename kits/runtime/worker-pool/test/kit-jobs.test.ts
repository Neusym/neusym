import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CODE_JOB_HANDLE_RELEASED,
  CODE_JOB_INPUT_INVALID,
  CODE_JOB_KIND_INVALID,
  CODE_JOB_KIND_NOT_OWNED,
  CODE_JOB_KIND_TAKEN,
  CODE_JOB_REGISTRATION_CLOSED,
  CODE_JOB_TOKEN_INVALID,
  JOBS_CONTRACT,
  JOBS_PORT,
  MAX_JOB_PAYLOAD_BYTES,
  jobQueueFor,
  type DeferJobInput,
  type DeferJobResult,
  type DeferredJob,
  type JobRunner,
  type JobsPort,
  type JobToken,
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
  /** The kit's view of `jobs@1`: the kernel's facade. */
  jobs?: JobsPort;
  token?: JobToken<unknown>;
  startError?: unknown;
  handlerCalls: number;
  /** What the handler does to the context before it defers (a kit trying to forge its origin). */
  tamper?: (ctx: RuntimeContext) => RuntimeContext;
}

/**
 * Defers as the kit does: through its `jobs@1` facade, context first, with its token. (The facade
 * refuses a bad context synchronously; async turns that into a rejection for the assertions.)
 */
const defer = async (state: JobKitState, ctx: RuntimeContext, input: DeferJobInput<unknown>): Promise<DeferJobResult> =>
  state.jobs!.defer(ctx, state.token!, input);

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
            await defer(state, state.tamper ? state.tamper(ctx) : ctx, { key: p.key, payload: p.payload ?? {} });
          },
        },
        start() {
          if (kind === undefined) return;
          try {
            state.jobs = handles.requirePort<JobsPort>(JOBS_PORT);
            state.token = state.jobs.registerRunner(kind, runner);
          } catch (err) {
            state.startError = err;
            throw err;
          }
        },
        stop() {
          if (state.token) state.jobs!.release(state.token);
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

async function boot(
  kits: readonly KitDefinition[],
  workerConfig: Record<string, unknown> = {},
  harness: { readonly maxEventDepth?: number } = {}
) {
  const h = await createBaseplateHarness({
    ...harness,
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
      assert.deepEqual([queued?.tenantId, queued?.status], ['t1', 'ready']);
      // Queued under a fresh key of its own, never the kit's key.
      assert.match(String(queued?.key), /^kjob_/);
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
      assert.deepEqual(open.map((j) => j.status).sort(), ['leased', 'ready']);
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
      await assert.rejects(defer(state, { ...shadow, mode: 'live' }, { key: 'c', payload: {} }), hasCode('CONTEXT_MODE_WIDENED'));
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
      await assert.rejects(defer(state, { ...alice, actorId: 'bob' }, { key: 'k', payload: {} }), hasCode('CONTEXT_ACTOR_MISMATCH'));
      await assert.rejects(defer(state, { ...alice, tenantId: 't2' }, { key: 'k', payload: {} }), hasCode('CONTEXT_TENANT_MISMATCH'));
      await assert.rejects(
        defer(state, { tenantId: 't1', actorId: 'bob', traceId: 'tr', mode: 'live' } as unknown as RuntimeContext, { key: 'k', payload: {} }),
        hasCode('CONTEXT_NOT_ISSUED')
      );
      const quiet = h.kernel.createContext({ tenantId: 't1', actorId: 'alice', capture: 'metadata' });
      await assert.rejects(defer(state, { ...quiet, capture: 'content' }, { key: 'k', payload: {} }), hasCode('CONTEXT_CAPTURE_WIDENED'));
      assert.equal((await queue.listJobs(jobQueueFor('probe/work'))).length, 0, 'nothing kept for a refused context');

      // What the payload says about who or where is just data.
      await defer(state, alice, {
        key: 'k',
        payload: { actorId: 'bob', tenantId: 't2', origin: { actorId: 'bob', mode: 'live' } },
      });
      await workers.runPending();
      assert.deepEqual([seen[0]?.tenantId, seen[0]?.actorId], ['t1', 'alice']);
    } finally {
      await h.stop();
    }
  });

  it('pins what only the kernel may say: a context copied with a lowered depth or a forged cause defers with the real ones', async () => {
    const seen: RuntimeContext[] = [];
    const state = newState();
    state.tamper = (ctx) => ({ ...ctx, eventDepth: 0, causationId: 'evt_forged' });
    const { h, workers } = await boot([jobKit('probe', 'probe/work', async (ctx) => void seen.push(ctx), state)]);
    try {
      await change(state.handles!, h.kernel.createContext({ tenantId: 't1', actorId: 'u1' }), { key: 'k' });
      assert.equal((await h.kernel.drainEvents('t1')).failed, 0);
      await workers.runPending();
      const [event] = await h.kernel.readEvents('t1', { types: [CHANGED] });
      assert.equal(seen.length, 1);
      assert.deepEqual([seen[0]!.causationId, seen[0]!.eventDepth], [event!.id, (event!.depth ?? 0) + 1]);
    } finally {
      await h.stop();
    }
  });

  it('the event depth limit stops a chain that runs through jobs, also when a handler lowers its depth', async () => {
    for (const lower of [false, true]) {
      const state = newState();
      if (lower) state.tamper = (ctx) => ({ ...ctx, eventDepth: 0 });
      // The job commits the event that deferred it again: event, job, event, job...
      const runner: JobRunner<unknown> = async (ctx) => change(state.handles!, ctx, { key: 'loop' });
      const { h, workers } = await boot([jobKit('probe', 'probe/work', runner, state)], { jobMaxAttempts: 1 }, { maxEventDepth: 3 });
      try {
        await change(state.handles!, h.kernel.createContext({ tenantId: 't1' }), { key: 'loop' });
        const errors: string[] = [];
        for (let round = 0; round < 20; round++) {
          await h.kernel.drainEvents('t1');
          const report = await workers.runPending();
          errors.push(...(report.jobOutcomes ?? []).flatMap((o) => (o.error !== undefined ? [o.error] : [])));
          if (report.leased === 0) break;
        }
        const depths = (await h.kernel.readEvents('t1', { types: [CHANGED] })).map((e) => e.depth ?? 0);
        assert.deepEqual(depths, [0, 1, 2, 3], `lowered: ${lower}`);
        assert.equal(errors.length, 1, errors.join('; '));
        // The job one hop past the limit fails to commit its event, and is dead (jobMaxAttempts 1).
        assert.match(errors[0]!, /4 hops .* the limit is 3/);
      } finally {
        await h.stop();
      }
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
        key: 'k',
        payload: { kind: 'probe/work', key: 'k', payload: {}, origin: { traceId: 'x', depth: 0, mode: 'live', actorId: 'admin' } },
        maxAttempts: 1000,
      });
      // Nothing it could ever run with: done at once, whatever attempts it asked for.
      const report = await workers.runPending();
      assert.deepEqual(report.jobOutcomes?.map((o) => [o.outcome, o.error]), [['skipped', 'JOB_RECORD_MISSING']]);
      assert.equal(calls, 0);
      assert.equal((await queue.listJobs(jobQueueFor('probe/work')))[0]?.status, 'done');
    } finally {
      await h.stop();
    }
  });

  it('a job put under a kit key, or under a queue key it saw, neither absorbs nor blocks a real defer', async () => {
    let writer!: RuntimeHandles;
    const runs: unknown[] = [];
    const state = newState();
    const { h, workers, queue } = await boot([
      jobKit('probe', 'probe/work', async (_ctx, job) => void runs.push(job.payload), state),
      queueKit((x) => (writer = x)),
    ]);
    try {
      const forger = writer.requirePort<QueueKitPort>(QUEUE_PORT);
      const mallory = h.kernel.createContext({ tenantId: 't1', actorId: 'mallory' });
      const forge = (key: string, delayMs = 0) =>
        forger.enqueue(mallory, {
          tenantId: 't1',
          queue: jobQueueFor('probe/work'),
          key,
          payload: { kind: 'probe/work', key: 'k' },
          delayMs,
        });
      // Every key a forger could guess from the kit's key, one of them held back for good.
      for (const key of ['k', '0:k', '1:k']) await forge(key);
      await forge('k#later', 10 * 365 * 24 * 3_600_000);

      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
      const first = await defer(state, ctx, { key: 'k', payload: { n: 1 } });
      assert.equal(first.deduplicated, false);
      // A key the forger can see on the queue: queueing under it changes nothing for the real job.
      const seen = (await forger.listJobs(mallory, jobQueueFor('probe/work'))).find((j) => j.id === first.jobId)!;
      await forge(seen.key);
      // A second defer of the key joins the real job that waits, not one of the forger's.
      const second = await defer(state, ctx, { key: 'k', payload: { n: 2 } });
      assert.deepEqual([second.jobId, second.deduplicated], [first.jobId, true]);

      const report = await workers.runPending({ refill: true, limit: 10 });
      const outcomes = (report.jobOutcomes ?? []).map((o) => o.outcome).sort();
      assert.deepEqual(outcomes, ['done', 'skipped', 'skipped', 'skipped']);
      assert.deepEqual(runs, [{ n: 1 }]);
      // Done and forgotten: the next defer of the key gets a job of its own.
      const third = await defer(state, ctx, { key: 'k', payload: { n: 3 } });
      assert.equal(third.deduplicated, false);
      await workers.runPending();
      assert.deepEqual(runs, [{ n: 1 }, { n: 3 }]);
      assert.equal((await queue.listJobs(jobQueueFor('probe/work'))).filter((j) => j.key === 'k#later')[0]?.status, 'ready');
    } finally {
      await h.stop();
    }
  });

  it('a kind is registered once, by a kit that starts with the workspace; the port has no other way in', async () => {
    const twice: KitDefinition = {
      ...jobKit('probe', 'probe/work', async () => {}, newState()),
      // Registers its own kind a second time.
      create: (handles) => ({
        start() {
          const jobs = handles.requirePort<JobsPort>(JOBS_PORT);
          jobs.registerRunner('probe/work', async () => {});
          jobs.registerRunner('probe/work', async () => {});
        },
      }),
    };
    await assert.rejects(boot([twice]), hasCode(CODE_JOB_KIND_TAKEN));
    const bad = newState();
    await assert.rejects(boot([jobKit('probe', 'Probe Work', async () => {}, bad)]), hasCode(CODE_JOB_KIND_INVALID));

    const state = newState();
    const { h, workers, queue } = await boot([jobKit('probe', 'probe/work', async () => {}, state)]);
    try {
      const jobs = state.handles!.requirePort<JobsPort>(JOBS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1' });
      // The token only names the kind: the provider knows the kit calling, so a copy of it names the
      // kind as well (a kit in a worker isolate only ever holds a copy)...
      await jobs.defer(ctx, { ...state.token! }, { key: 'from-a-copy', payload: {} });
      assert.equal((await queue.listJobs(jobQueueFor('probe/work'))).length, 1);
      // ...and what names no kind registered here defers nothing, and releases nothing.
      const invalid = hasCode(CODE_JOB_TOKEN_INVALID);
      for (const fake of [{ kind: 'probe/nothing' }, { kind: 42 }, 'probe/work', undefined]) {
        await assert.rejects(async () => jobs.defer(ctx, fake as JobToken, { key: 'k', payload: {} }), invalid);
        assert.throws(() => jobs.release(fake as JobToken), invalid);
      }
      // The host registers what it likes, but not a kind a kit holds.
      assert.throws(() => h.kernel.requirePort<JobsPort>(JOBS_PORT).registerRunner('probe/work', async () => {}), hasCode(CODE_JOB_KIND_TAKEN));
      // Before any work runs, another kind may still be wired (the boot is the host's setup)...
      jobs.release(jobs.registerRunner('probe/other', async () => {}));
      // ...after, never: a kit cannot register at a time of its choosing.
      await workers.runPending();
      assert.throws(() => jobs.registerRunner('probe/late', async () => {}), hasCode(CODE_JOB_REGISTRATION_CLOSED));

      // A released kind defers nothing.
      jobs.release(state.token!);
      jobs.release(state.token!);
      await assert.rejects(defer(state, ctx, { key: 'k', payload: {} }), hasCode(CODE_JOB_HANDLE_RELEASED));
    } finally {
      await h.stop();
    }
  });

  it('a kind belongs to the kit that registered it: no other kit, nor the host, registers, defers into or releases it', async () => {
    const notOwned = hasCode(CODE_JOB_KIND_NOT_OWNED);
    // A kit registering under another kit's id is refused, whether or not that kit registered the kind.
    for (const stolen of ['probe/work', 'probe/stolen']) {
      await assert.rejects(
        boot([jobKit('probe', 'probe/work', async () => {}, newState()), jobKit('squatter', stolen, async () => {}, newState())]),
        notOwned,
        stolen
      );
    }

    let runs = 0;
    const owner = newState();
    const other = newState();
    const { h, workers, queue } = await boot([
      jobKit('probe', 'probe/work', async () => void runs++, owner),
      // Registers nothing; it holds a jobs@1 facade of its own.
      jobKit('squatter', undefined, async () => {}, other),
    ]);
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1' });
      const squatterJobs = other.handles!.requirePort<JobsPort>(JOBS_PORT);
      const host = h.kernel.requirePort<JobsPort>(JOBS_PORT);
      // The owner's own token, handed on, or a look-alike, defers nothing into the owner's kind and
      // releases nothing: the provider reads the caller from the kernel, not from the token.
      for (const token of [owner.token!, { kind: 'probe/work' }]) {
        await assert.rejects(async () => squatterJobs.defer(ctx, token, { key: 'k', payload: { forged: true } }), notOwned);
        assert.throws(() => squatterJobs.release(token), notOwned);
        await assert.rejects(async () => host.defer(ctx, token, { key: 'k', payload: { forged: true } }), notOwned);
        assert.throws(() => host.release(token), notOwned);
      }
      assert.equal((await queue.listJobs(jobQueueFor('probe/work'))).length, 0);

      // The host owns what it registers, and a kit cannot defer into that either.
      const hostToken = host.registerRunner('ops/sweep', async () => {});
      await assert.rejects(async () => squatterJobs.defer(ctx, hostToken, { key: 'k', payload: {} }), notOwned);
      assert.throws(() => squatterJobs.release(hostToken), notOwned);
      await host.defer(ctx, hostToken, { key: 'k', payload: {} });
      assert.equal((await queue.listJobs(jobQueueFor('ops/sweep'))).length, 1);

      // The owner still defers into its kind, and its runner is the one that runs.
      await defer(owner, ctx, { key: 'k', payload: {} });
      await workers.runPending();
      assert.equal(runs, 1);
    } finally {
      await h.stop();
    }
  });

  it('a token defers nothing once its kit or the worker pool stopped', async () => {
    const state = newState();
    const { h } = await boot([jobKit('probe', 'probe/work', async () => {}, state)]);
    const ctx = h.kernel.createContext({ tenantId: 't1' });
    await defer(state, ctx, { key: 'k', payload: {} });
    await h.stop();
    await assert.rejects(defer(state, ctx, { key: 'k2', payload: {} }), hasCode(CODE_JOB_HANDLE_RELEASED));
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
      await assert.rejects(defer(state, ctx, { key: '', payload: {} }), invalid);
      await assert.rejects(defer(state, ctx, { key: 'k'.repeat(201), payload: {} }), invalid);
      await assert.rejects(defer(state, ctx, { key: 'k', payload: 'x'.repeat(MAX_JOB_PAYLOAD_BYTES) }), invalid);
      await assert.rejects(defer(state, ctx, { key: 'k', payload: undefined }), invalid);
      const cyclic: Record<string, unknown> = {};
      cyclic.self = cyclic;
      await assert.rejects(defer(state, ctx, { key: 'k', payload: cyclic }), invalid);
      assert.equal((await queue.listJobs(jobQueueFor('probe/work'))).length, 0);
      await defer(state, ctx, { key: 'k'.repeat(200), payload: 'x'.repeat(MAX_JOB_PAYLOAD_BYTES - 2) });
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
                await defer(state, ctx, { key: 'k', payload: {} });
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
