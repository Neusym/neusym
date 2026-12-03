import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { JOBS_CONTRACT, JOBS_PORT, type JobsPort, type JobToken } from '@neusym/contract-jobs';
import { OPERATIONS_CONTRACT, OPERATIONS_PORT } from '@neusym/contract-operations';
import { QUEUE_PORT } from '@neusym/contract-queue';
import { SAGA_CONTRACT, SAGA_PORT } from '@neusym/contract-saga';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { TIMERS_CONTRACT, TIMERS_PORT } from '@neusym/contract-timers';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryQueueDriver from '@neusym/driver-queue-memory';
import memoryStoreDriver from '@neusym/driver-store-memory';
import tasksKit from '@neusym/kit-tasks';
import workerPoolKit from '@neusym/kit-worker-pool';
import { EMPTY_CONFIG_SCHEMA, type DriverDefinition, type KitDefinition, type RuntimeContext, type RuntimeHandles } from '@neusym/sdk';
import { createBaseplateHarness } from '@neusym/testkit';
import { runWorkerSweepTick, WorkerSweepState, type WorkerSweepKernel } from '../src/index.js';

const CHANGED = 'probe.changed';

/** What the stub sweepers and the probe kit saw, in order. */
type Log = string[];

const sweepResult = (confirmed: number) => ({ scanned: 1, confirmed, rejected: 0, pending: 0, escalated: 0 });
const resumeResult = { scanned: 0, compensated: 0, needsReconciliation: 0, failed: 0 };

/** Provides `timers@1`, `operations@1` and `saga@1` that log their calls; `broken`'s sweep throws. */
function sweepersKit(log: Log): KitDefinition {
  let fires = 0;
  return {
    manifest: {
      id: 'sweepers',
      version: '0.1.0',
      needs: { minLevel: 'review' },
      provides: [TIMERS_PORT, OPERATIONS_PORT, SAGA_PORT],
      requires: [],
      optional: [],
      owns: [],
      collections: [],
      runs: [],
      contributes: [],
      events: { publishes: [], listens: [] },
      configSchema: EMPTY_CONFIG_SCHEMA,
    },
    contracts: { ports: [TIMERS_CONTRACT, OPERATIONS_CONTRACT, SAGA_CONTRACT] },
    create: () => ({
      ports: {
        [TIMERS_PORT]: {
          fireDue: async () => {
            log.push('fire');
            return fires++ === 0
              ? { leased: 1, outcomes: [{ tenantId: 't1', timerId: 'tm-1', outcome: 'fired' }] }
              : { leased: 0, outcomes: [] };
          },
        },
        [OPERATIONS_PORT]: {
          sweepUnknown: async (ctx: RuntimeContext) => {
            log.push(`sweep:${ctx.tenantId}:${ctx.actorId}`);
            if (ctx.tenantId === 'broken') throw new Error('store unreachable');
            return sweepResult(ctx.tenantId === 't1' ? 1 : 0);
          },
        },
        [SAGA_PORT]: {
          resumeStalledCompensations: async (ctx: RuntimeContext) => {
            log.push(`saga:${ctx.tenantId}`);
            return resumeResult;
          },
        },
      },
    }),
  };
}

/** A kit whose `probe.changed` handler defers a `probe/work` job keyed by the event's `key`. */
function probeKit(log: Log, capture: (h: RuntimeHandles) => void): KitDefinition {
  let jobs: JobsPort | undefined;
  let token: JobToken<unknown> | undefined;
  return {
    manifest: {
      id: 'probe',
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
    },
    contracts: { ports: [JOBS_CONTRACT], events: [{ type: CHANGED }] },
    create(handles) {
      capture(handles);
      return {
        events: {
          [CHANGED]: async (ev, ctx) => {
            const key = (ev.payload as { key: string }).key;
            log.push(`deliver:${key}`);
            await jobs!.defer(ctx, token!, { key, payload: {} });
          },
        },
        start() {
          jobs = handles.requirePort<JobsPort>(JOBS_PORT);
          token = jobs.registerRunner('probe/work', async (_ctx, job) => void log.push(`job:${job.key}`));
        },
        stop() {
          if (token) jobs!.release(token);
        },
      };
    },
  };
}

async function boot(log: Log) {
  let probe!: RuntimeHandles;
  const h = await createBaseplateHarness({
    level: 'review',
    driverDefinitions: new Map<string, DriverDefinition>([
      ['store', memoryStoreDriver],
      ['bus', inprocBusDriver],
      ['queue', memoryQueueDriver],
    ]),
    kits: [tasksKit, workerPoolKit, sweepersKit(log), probeKit(log, (x) => (probe = x))],
    grants: { contextIssuer: ['worker-pool'] },
    levelRules: [],
  });
  const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
  tasks.registerExecutor(async (ctx, task) => {
    log.push(`task:${task.prompt}`);
    return (await tasks.completeTask(ctx, task.id, { output: 'done' })).task;
  });
  const change = (ctx: RuntimeContext, key: string) =>
    probe.storeFor(ctx).commit({ events: [{ type: CHANGED, source: 'probe', traceId: ctx.traceId, payload: { key } }] });
  return { h, tasks, change };
}

/** A clock the test moves. */
function testClock(startMs = 0) {
  let nowMs = startMs;
  return {
    nowMs: () => nowMs,
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

describe('@neusym/operator runWorkerSweepTick', () => {
  it('delivers, fires timers, sweeps each tenant, then runs queued tasks and deferred kit jobs, and reports it all', async () => {
    const log: Log = [];
    const { h, tasks, change } = await boot(log);
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
      await tasks.createTask(ctx, { prompt: 'p1' });
      await change(ctx, 'k1');
      const tenantErrors: string[] = [];
      const report = await runWorkerSweepTick(h.kernel, {
        tenantIds: ['t1', 'broken', 't1'],
        refill: true,
        onTenantError: (tenantId) => tenantErrors.push(tenantId),
      });

      // Events delivered before timers fired; sweeps (broken failing alone) before work ran.
      assert.deepEqual(log.slice(0, 5), ['deliver:k1', 'fire', 'sweep:broken:system:sweeper', 'sweep:t1:system:sweeper', 'saga:t1']);
      assert.deepEqual(log.slice(5).sort(), ['job:k1', 'task:p1']);
      assert.deepEqual(tenantErrors, ['broken']);
      assert.equal(report.timers?.leased, 1);
      assert.equal(report.tenants.length, 2);
      assert.equal(report.tenants[0]?.tenantId, 'broken');
      assert.match(String((report.tenants[0]?.error as Error).message), /store unreachable/);
      assert.deepEqual(report.tenants[1], { tenantId: 't1', operations: sweepResult(1), compensations: resumeResult });
      assert.deepEqual(report.work?.outcomes.map((o) => [o.tenantId, o.outcome]), [['t1', 'completed']]);
      assert.deepEqual(report.work?.jobOutcomes?.map((o) => [o.tenantId, o.kind, o.key, o.outcome]), [['t1', 'probe/work', 'k1', 'done']]);
      assert.deepEqual([report.timersLeased, report.jobsLeased, report.didWork], [1, 2, true]);
      assert.deepEqual(report.deliveryFailures, []);
      assert.equal(report.pruned, undefined, 'no state, no prune');

      const idle = await runWorkerSweepTick(h.kernel, { tenantIds: ['t1'] });
      assert.deepEqual([idle.timersLeased, idle.jobsLeased, idle.didWork], [0, 0, false]);
    } finally {
      await h.stop();
    }
  });

  it('with a state: sweeps the tenants the store names after a restart, and prunes closed queue jobs when due', async () => {
    const log: Log = [];
    const { h, tasks } = await boot(log);
    try {
      // Work of a tenant no host configuration names: only the store knows it.
      await tasks.createTask(h.kernel.createContext({ tenantId: 'dormant', actorId: 'u1' }), { prompt: 'p-dormant' });
      const clock = testClock();
      const state = new WorkerSweepState({
        clock,
        tenantIds: ['t1'],
        pruneCompleted: { olderThanMs: 1_000, intervalMs: 10_000 },
      });

      const first = await runWorkerSweepTick(h.kernel, { state });
      assert.deepEqual(first.tenants.map((t) => t.tenantId), ['dormant', 't1']);
      assert.deepEqual(first.work?.outcomes.map((o) => [o.tenantId, o.outcome]), [['dormant', 'completed']]);
      assert.deepEqual(first.pruned, { removed: 0 }, 'the first tick prunes; nothing is old enough yet');

      // Within the scan interval: the active tenants only, and no prune.
      clock.advance(5_000);
      state.addTenant('oidc-1');
      const second = await runWorkerSweepTick(h.kernel, { state });
      assert.deepEqual(second.tenants.map((t) => t.tenantId), ['oidc-1', 't1']);
      assert.equal(second.pruned, undefined);
      assert.deepEqual(state.activeTenantIds(), ['oidc-1', 't1']);

      // A minute on: scanned again (and every tenant found so far swept), and pruned.
      clock.advance(60_000);
      h.clock.advance(5_000);
      const third = await runWorkerSweepTick(h.kernel, { state });
      assert.deepEqual(third.tenants.map((t) => t.tenantId), ['dormant', 'oidc-1', 't1']);
      assert.deepEqual(third.pruned, { removed: 1 }, "the dormant task's done job");
      assert.equal((await h.kernel.requirePort<{ listAllJobs(q: string): Promise<unknown[]> }>(QUEUE_PORT).listAllJobs('tasks')).length, 0);
    } finally {
      await h.stop();
    }
  });

  it('scans the whole log again on a new kernel, reports a failed scan or prune, and skips missing ports', async () => {
    const scans: number[] = [];
    let failScan = false;
    let prune: ((olderThanMs: number) => Promise<number>) | undefined;
    const fake = (): WorkerSweepKernel =>
      ({
        settleEvents: async () => undefined,
        drainEvents: async () => undefined,
        createContext: (c: { tenantId: string }) => c,
        scanEventTenants: async (afterSeq: number) => {
          scans.push(afterSeq);
          if (failScan) throw new Error('store busy');
          return { tenantIds: ['stored'], headSeq: 9 };
        },
        getPort: (name: string) =>
          name === OPERATIONS_PORT
            ? { sweepUnknown: async () => sweepResult(0) }
            : name === QUEUE_PORT && prune
              ? { pruneCompleted: prune }
              : name === QUEUE_PORT
                ? {}
                : undefined,
      }) as unknown as WorkerSweepKernel;
    const clock = testClock(100);
    const state = new WorkerSweepState({ clock, tenantIds: ['a'], pruneCompleted: { olderThanMs: 0, intervalMs: 1 } });
    const k1 = fake();

    const first = await runWorkerSweepTick(k1, { state });
    assert.deepEqual(first.tenants.map((t) => t.tenantId), ['a', 'stored']);
    assert.deepEqual(first.pruned, { unsupported: true });
    assert.equal(first.work, undefined);
    assert.equal(first.timers, undefined);
    assert.equal(first.didWork, false);

    clock.advance(60_000);
    failScan = true;
    prune = async () => {
      throw new Error('queue closed');
    };
    const scanErrors: unknown[] = [];
    const second = await runWorkerSweepTick(k1, { state, onTenantScanError: (err) => scanErrors.push(err) });
    assert.deepEqual(second.tenants.map((t) => t.tenantId), ['a'], 'the tenants it knew');
    assert.match(String((second.tenantScanError as Error).message), /store busy/);
    assert.equal(scanErrors.length, 1);
    assert.match(String((second.pruned?.error as Error).message), /queue closed/);

    failScan = false;
    clock.advance(1);
    await runWorkerSweepTick(k1, { state });
    // A reload's kernel: the whole log again at once, whatever the interval.
    await runWorkerSweepTick(fake(), { state });
    assert.deepEqual(scans, [0, 9, 9, 0]);

    assert.throws(() => new WorkerSweepState({ clock, pruneCompleted: { olderThanMs: -1 } }), /non-negative/);
    assert.throws(() => new WorkerSweepState({ clock, tenantScanIntervalMs: Number.NaN }), /non-negative/);
  });
});
