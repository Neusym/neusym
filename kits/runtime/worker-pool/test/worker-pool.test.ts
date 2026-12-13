import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  PLATFORM_CONTEXT_TENANT,
  QUEUE_CONTRACT,
  QUEUE_PORT,
  type QueueDriver,
  type QueueKitPort,
  type QueuePlatformKitPort,
} from '@neusym/contract-queue';
import { REDACTOR_CONTRACT, REDACTOR_PORT, type RedactorPort } from '@neusym/contract-redactor';
import { EVENT_SIGNAL_RESOLVED, EVENT_TASK_CHANGED, TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import {
  CODE_WORKER_ROLE_MISMATCH,
  CODE_WORKER_ROLE_NOT_ALLOWED,
  TASK_QUEUE,
  taskQueueForRole,
  WORKERS_PORT,
  type TaskJobPayload,
  type WorkersPort,
} from '@neusym/contract-workers';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryQueueDriver from '@neusym/driver-queue-memory';
import memoryStoreDriver from '@neusym/driver-store-memory';
import tasksKit from '@neusym/kit-tasks';
import {
  EMPTY_CONFIG_SCHEMA,
  type DriverDefinition,
  type KitDefinition,
  type RuntimeContext,
  type RuntimeHandles,
} from '@neusym/sdk';
import { createBaseplateHarness } from '@neusym/testkit';
import workerPoolKit, { RETRIES_EXHAUSTED } from '../src/index.js';

const JOB_REQUESTED = 'job.requested';

/** Publishes `job.requested`, and turns each one into a task (as an event trigger would). */
function starterKit(capture: (h: RuntimeHandles) => void): KitDefinition {
  return {
    manifest: {
      id: 'starter',
      version: '0.1.0',
      needs: { minLevel: 'review' },
      provides: [],
      requires: ['tasks@1'],
      optional: [],
      owns: [],
      collections: [],
      runs: [],
      contributes: [],
      events: { publishes: [JOB_REQUESTED], listens: [JOB_REQUESTED] },
      configSchema: EMPTY_CONFIG_SCHEMA,
    },
    contracts: { events: [{ type: JOB_REQUESTED }] },
    create(handles) {
      capture(handles);
      return {
        events: {
          [JOB_REQUESTED]: async (_ev, ctx) => {
            await handles.requirePort<TasksPort>(TASKS_PORT).createTask(ctx, { prompt: 'started by an event' });
          },
        },
      };
    },
  };
}

/** Publishes `signal.resolved`, as an approvals kit would for the approver who answered. */
function resolverKit(capture: (h: RuntimeHandles) => void): KitDefinition {
  return {
    manifest: {
      id: 'resolver',
      version: '0.1.0',
      needs: { minLevel: 'review' },
      provides: [],
      requires: [],
      optional: [],
      owns: [],
      collections: [],
      runs: [],
      contributes: [],
      events: { publishes: [EVENT_SIGNAL_RESOLVED], listens: [] },
      configSchema: EMPTY_CONFIG_SCHEMA,
    },
    create(handles) {
      capture(handles);
      return {};
    },
  };
}

/** Requires `queue@1` and hands its handles out; `issuer` asks for `contextIssuer`. */
function queueProbeKit(id: string, capture: (h: RuntimeHandles) => void, issuer = false): KitDefinition {
  return {
    manifest: {
      id,
      version: '0.1.0',
      needs: { minLevel: 'review' },
      provides: [],
      requires: [QUEUE_PORT],
      optional: [],
      ...(issuer ? { requests: { contextIssuer: true } } : {}),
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

type QueueCall = (...args: unknown[]) => Promise<unknown>;

/** The memory queue driver with some of its calls wrapped (`hook(next, ...args)` decides what happens). */
function hookedQueue(hooks: Partial<Record<keyof QueueDriver, (next: QueueCall, ...args: unknown[]) => Promise<unknown>>>): DriverDefinition {
  return {
    ...memoryQueueDriver,
    async create(env, config) {
      const inner = (await memoryQueueDriver.create(env, config)) as QueueDriver;
      return new Proxy(inner, {
        get(target, prop, receiver) {
          const value = Reflect.get(target, prop, receiver) as unknown;
          if (typeof value !== 'function') return value;
          const next = (value as QueueCall).bind(target);
          const hook = hooks[prop as keyof QueueDriver];
          return hook ? (...args: unknown[]) => hook(next, ...args) : next;
        },
      });
    },
  };
}

const SECRET = 'sk-live-0123456789';

/** Provides redactor@1 (the worker pool's optional port), redacting one known secret. */
function secretsKit(): KitDefinition {
  const secrets: RedactorPort = {
    warmTenant: async () => {},
    redactText: (_ctx, text) => text.split(SECRET).join('[REDACTED]'),
    redactValue: (_ctx, value) => value,
    containsSecret: (_ctx, text) => text.includes(SECRET),
  };
  return {
    manifest: {
      id: 'fake-secrets',
      version: '0.1.0',
      needs: { minLevel: 'review' },
      provides: [REDACTOR_PORT],
      requires: [],
      optional: [],
      owns: [],
      collections: [],
      runs: [],
      contributes: [],
      events: { publishes: [], listens: [] },
      configSchema: EMPTY_CONFIG_SCHEMA,
    },
    contracts: { ports: [REDACTOR_CONTRACT] },
    create: () => ({ ports: { [REDACTOR_PORT]: secrets } }),
  };
}

async function boot(
  extraKits: readonly KitDefinition[] = [],
  workerConfig?: Record<string, unknown>,
  queueDriver: DriverDefinition = memoryQueueDriver,
  tasksConfig?: Record<string, unknown>
) {
  const kitConfigs: Record<string, Record<string, unknown>> = {};
  if (workerConfig) kitConfigs['worker-pool'] = workerConfig;
  if (tasksConfig) kitConfigs.tasks = tasksConfig;
  const h = await createBaseplateHarness({
    level: 'review',
    driverDefinitions: new Map<string, DriverDefinition>([
      ['store', memoryStoreDriver],
      ['bus', inprocBusDriver],
      ['queue', queueDriver],
    ]),
    kits: [tasksKit, workerPoolKit, ...extraKits],
    grants: { contextIssuer: ['worker-pool'] },
    levelRules: [],
    ...(Object.keys(kitConfigs).length > 0 ? { kitConfigs } : {}),
  });
  return {
    h,
    tasks: h.kernel.requirePort<TasksPort>(TASKS_PORT),
    workers: h.kernel.requirePort<WorkersPort>(WORKERS_PORT),
    queue: h.kernel.requirePort<QueueDriver>(QUEUE_PORT),
  };
}

/** An executor that records the context it ran under and answers at once. */
function answering(tasks: TasksPort, seen: RuntimeContext[]) {
  tasks.registerExecutor(async (ctx, task) => {
    seen.push(ctx);
    return (await tasks.completeTask(ctx, task.id, { output: 'done' })).task;
  });
}

describe('@neusym/kit-worker-pool (queued tasks run by workers under their origin)', () => {
  it("review #2: a kit reaches only its own tenant's jobs; only a contextIssuer kit gets the cross-tenant members", async () => {
    let tenantKit!: RuntimeHandles;
    let issuerKit!: RuntimeHandles;
    const h = await createBaseplateHarness({
      level: 'review',
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['queue', memoryQueueDriver],
      ]),
      kits: [
        tasksKit,
        workerPoolKit,
        queueProbeKit('tenant-probe', (x) => (tenantKit = x)),
        queueProbeKit('issuer-probe', (x) => (issuerKit = x), true),
      ],
      grants: { contextIssuer: ['worker-pool', 'issuer-probe'] },
      levelRules: [],
    });
    try {
      const raw = h.kernel.requirePort<QueueDriver>(QUEUE_PORT);
      const port = tenantKit.requirePort<QueueKitPort>(QUEUE_PORT);
      const t1 = h.kernel.createContext({ tenantId: 't1' });
      const mismatch = (err: unknown) => (err as { code?: unknown }).code === 'CONTEXT_TENANT_MISMATCH';
      const theirs = (await raw.enqueue({ tenantId: 't2', queue: 'probe', key: 'k', payload: {} })).job;
      const mine = (await port.enqueue(t1, { tenantId: 't1', queue: 'probe', key: 'k', payload: {} })).job;

      // Another tenant's jobs can be neither made, read nor listed.
      assert.throws(() => port.enqueue(t1, { tenantId: 't2', queue: 'probe', key: 'x', payload: {} }), mismatch);
      assert.throws(() => port.getJob(t1, 't2', theirs.id), mismatch);
      assert.throws(() => port.listJobs(t1, 'probe', { tenantId: 't2' }), mismatch);
      assert.throws(() => port.listJobs({ ...t1, tenantId: 't2' }, 'probe', { tenantId: 't2' }), mismatch);
      assert.equal(await port.getJob(t1, 't1', theirs.id), undefined);
      // A listing naming no tenant lists the context's.
      assert.deepEqual((await port.listJobs(t1, 'probe')).map((j) => j.id), [mine.id]);
      assert.deepEqual((await raw.listJobs('probe')).map((j) => j.tenantId), ['t2', 't1']);

      // Leasing, answering and sweeping cross tenants: not on a kit without contextIssuer.
      for (const member of ['lease', 'heartbeat', 'complete', 'fail', 'listAllJobs']) {
        assert.equal((port as unknown as Record<string, unknown>)[member], undefined, member);
      }
      // A kit with it gets them, under a context the kernel issued; its listJobs is still one tenant's.
      const platform = issuerKit.requirePort<QueuePlatformKitPort>(QUEUE_PORT);
      const sweep = issuerKit.issueContext!({ tenantId: PLATFORM_CONTEXT_TENANT });
      assert.deepEqual((await platform.listAllJobs(sweep, 'probe')).map((j) => j.tenantId), ['t2', 't1']);
      assert.throws(() => platform.listJobs(sweep, 'probe', { tenantId: 't1' }), mismatch);
      assert.throws(
        () => platform.lease({ tenantId: PLATFORM_CONTEXT_TENANT } as RuntimeContext, 'probe', { workerId: 'w' }),
        (err: unknown) => (err as { code?: unknown }).code === 'CONTEXT_NOT_ISSUED'
      );
      assert.equal((await platform.lease(sweep, 'probe', { workerId: 'w', limit: 2 })).length, 2);
    } finally {
      await h.stop();
    }
  });

  it('queues a task when it is created and runs it as the same actor, in the same trace', async () => {
    const { h, tasks, workers, queue } = await boot();
    const seen: RuntimeContext[] = [];
    answering(tasks, seen);
    const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
    const task = await tasks.createTask(ctx, { prompt: 'p' });
    await h.kernel.drainEvents('t1');

    const jobs = await queue.listJobs<TaskJobPayload>(TASK_QUEUE);
    assert.deepEqual(jobs.map((j) => [j.tenantId, j.key, j.status]), [['t1', task.id, 'ready']]);
    assert.deepEqual(jobs[0]!.payload.origin, { traceId: ctx.traceId, depth: 0, actorId: 'u1' });

    const report = await workers.runPending();
    assert.deepEqual(report.outcomes.map((o) => [o.taskId, o.outcome, o.attempt]), [[task.id, 'completed', 1]]);
    assert.deepEqual([seen[0]?.tenantId, seen[0]?.actorId, seen[0]?.traceId], ['t1', 'u1', ctx.traceId]);
    assert.equal((await tasks.getTask(ctx, task.id))?.status, 'completed');
    assert.equal((await queue.listJobs(TASK_QUEUE))[0]?.status, 'done');
    // The run's events act for the same actor and stay in the admission's trace
    const runEvents = await h.kernel.readEvents('t1', { taskId: task.id });
    assert.ok(runEvents.length > 0 && runEvents.every((e) => e.actorId === 'u1' && e.traceId === ctx.traceId));
    assert.equal((await workers.runPending()).leased, 0);
    await h.stop();
  });

  it('continues the event chain: a task an event started runs with that event as cause, one hop deeper', async () => {
    let starter!: RuntimeHandles;
    const { h, tasks, workers } = await boot([starterKit((x) => (starter = x))]);
    const seen: RuntimeContext[] = [];
    answering(tasks, seen);
    const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
    const committed = await starter.storeFor(ctx).commit({
      events: [{ type: JOB_REQUESTED, source: 'starter', traceId: ctx.traceId, payload: {} }],
    });
    const cause = committed.events[0]!;
    await h.kernel.drainEvents('t1');

    const report = await workers.runPending();
    assert.equal(report.outcomes[0]?.outcome, 'completed');
    assert.deepEqual([seen[0]?.actorId, seen[0]?.causationId, seen[0]?.eventDepth], ['u1', cause.id, 1]);
    const runEvents = await h.kernel.readEvents('t1', { taskId: report.outcomes[0]!.taskId });
    assert.ok(runEvents.every((e) => e.causationId === cause.id && e.depth === 1), JSON.stringify(runEvents));
    await h.stop();
  });

  it("resumes a task woken by another actor's signal for the task's own actor, never the resolver", async () => {
    let resolver!: RuntimeHandles;
    const { h, tasks, workers } = await boot([resolverKit((x) => (resolver = x))]);
    const seen: RuntimeContext[] = [];
    tasks.registerExecutor(async (ctx, task) => {
      seen.push(ctx);
      if (task.signal === undefined) {
        return tasks.transitionTask(ctx, task.id, 'waiting', { waitingFor: { kind: 'approval', ref: 'apr-1' } });
      }
      return (await tasks.completeTask(ctx, task.id, { output: 'approved' })).task;
    });
    const requester = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
    const task = await tasks.createTask(requester, { prompt: 'needs approval' });
    await h.kernel.drainEvents('t1');
    assert.deepEqual((await workers.runPending()).outcomes.map((o) => o.outcome), ['waiting']);

    // The approver resolves the wait: the wake is committed in the approver's delivery
    const approver = h.kernel.createContext({ tenantId: 't1', actorId: 'approver' });
    const resolution = await resolver.storeFor(approver).commit({
      events: [
        {
          type: EVENT_SIGNAL_RESOLVED,
          source: 'resolver',
          traceId: approver.traceId,
          payload: { kind: 'approval', ref: 'apr-1', outcome: 'approved' },
        },
      ],
    });
    await h.kernel.drainEvents('t1');
    const woken = await tasks.getTask(requester, task.id);
    assert.deepEqual(woken?.signal, {
      kind: 'approval',
      ref: 'apr-1',
      outcome: 'approved',
      resolvedBy: 'approver',
      resolutionId: resolution.events[0]!.id,
    });

    const report = await workers.runPending();
    assert.deepEqual(report.outcomes.map((o) => o.outcome), ['completed']);
    assert.deepEqual(seen.map((c) => c.actorId), ['u1', 'u1'], 'both runs act for the requester');
    const changes = await h.kernel.readEvents('t1', { taskId: task.id, types: [EVENT_TASK_CHANGED] });
    const completed = changes.find((e) => (e.payload as { status?: string }).status === 'completed');
    assert.equal(completed?.actorId, 'u1');
    await h.stop();
  });

  it('a wake that arrives while the job is still leased is not lost: the task gets a job of its own', async () => {
    let resolver!: RuntimeHandles;
    const { h, tasks, workers } = await boot([resolverKit((x) => (resolver = x))]);
    const requester = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
    const approver = h.kernel.createContext({ tenantId: 't1', actorId: 'approver' });
    tasks.registerExecutor(async (ctx, task) => {
      if (task.signal !== undefined) return (await tasks.completeTask(ctx, task.id, { output: 'approved' })).task;
      const parked = await tasks.transitionTask(ctx, task.id, 'waiting', { waitingFor: { kind: 'approval', ref: 'apr-1' } });
      // The approval lands while this worker still holds the task's job
      await resolver.storeFor(approver).commit({
        events: [{ type: EVENT_SIGNAL_RESOLVED, source: 'resolver', traceId: approver.traceId, payload: { kind: 'approval', ref: 'apr-1', outcome: 'ok' } }],
      });
      await h.kernel.drainEvents('t1');
      return parked;
    });
    const task = await tasks.createTask(requester, { prompt: 'needs approval' });
    await h.kernel.drainEvents('t1');

    await workers.runPending();
    assert.equal((await tasks.getTask(requester, task.id))?.status, 'queued');
    const second = await workers.runPending();
    assert.deepEqual(second.outcomes.map((o) => o.outcome), ['completed']);
    await h.stop();
  });

  it('review #44: a wake landing between reading the task and completing its job still leaves the task a job', async () => {
    let resolver!: RuntimeHandles;
    let wakeBeforeComplete: (() => Promise<void>) | undefined;
    const queueDriver = hookedQueue({
      complete: async (next, ...args) => {
        const wake = wakeBeforeComplete;
        wakeBeforeComplete = undefined;
        // The approval lands after finish() read "waiting" and before the job is completed.
        if (wake) await wake();
        return next(...args);
      },
    });
    const { h, tasks, workers } = await boot([resolverKit((x) => (resolver = x))], undefined, queueDriver);
    const requester = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
    const approver = h.kernel.createContext({ tenantId: 't1', actorId: 'approver' });
    tasks.registerExecutor(async (ctx, task) => {
      if (task.signal !== undefined) return (await tasks.completeTask(ctx, task.id, { output: 'approved' })).task;
      return tasks.transitionTask(ctx, task.id, 'waiting', { waitingFor: { kind: 'approval', ref: 'apr-1' } });
    });
    wakeBeforeComplete = async () => {
      await resolver.storeFor(approver).commit({
        events: [{ type: EVENT_SIGNAL_RESOLVED, source: 'resolver', traceId: approver.traceId, payload: { kind: 'approval', ref: 'apr-1', outcome: 'ok' } }],
      });
      await h.kernel.drainEvents('t1');
    };
    const task = await tasks.createTask(requester, { prompt: 'needs approval' });
    await h.kernel.drainEvents('t1');

    await workers.runPending();
    assert.equal(wakeBeforeComplete, undefined, 'the wake was delivered inside complete()');
    assert.equal((await tasks.getTask(requester, task.id))?.status, 'queued');
    const second = await workers.runPending();
    assert.deepEqual(second.outcomes.map((o) => o.outcome), ['completed']);
    await h.stop();
  });

  it('fails a task whose job died with its worker on the last attempt, instead of leaving it pending', async () => {
    const { h, tasks, workers, queue } = await boot([], { maxAttempts: 1, leaseMs: 1_000 });
    tasks.registerExecutor(async (ctx, task) => (await tasks.completeTask(ctx, task.id, { output: 'never' })).task);
    const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
    const task = await tasks.createTask(ctx, { prompt: 'p' });
    await h.kernel.drainEvents('t1');

    // A worker takes the job and dies without answering
    assert.equal((await queue.lease(TASK_QUEUE, { workerId: 'crashed', limit: 1, leaseMs: 1_000 })).length, 1);
    h.clock.advance(2_000);
    const report = await workers.runPending();
    assert.equal(report.leased, 0);
    assert.equal((await queue.listJobs(TASK_QUEUE))[0]?.status, 'dead');
    const failed = await tasks.getTask(ctx, task.id);
    assert.deepEqual([failed?.status, failed?.haltCode], ['failed', RETRIES_EXHAUSTED]);
    await h.stop();
  });

  it('retries a run that throws from its checkpoint, then marks the task failed after maxAttempts', async () => {
    const { h, tasks, workers, queue } = await boot([], { maxAttempts: 2, retryAfterMs: 1_000 });
    let calls = 0;
    tasks.registerExecutor(async () => {
      calls++;
      throw new Error('model unavailable');
    });
    const ctx = h.kernel.createContext({ tenantId: 't1' });
    const task = await tasks.createTask(ctx, { prompt: 'p' });
    await h.kernel.drainEvents('t1');

    const first = await workers.runPending();
    assert.deepEqual(first.outcomes.map((o) => [o.outcome, o.error]), [['retry', 'model unavailable']]);
    assert.equal((await tasks.getTask(ctx, task.id))?.status, 'running');
    assert.equal((await workers.runPending()).leased, 0, 'not before the retry delay');

    h.clock.advance(1_000);
    const second = await workers.runPending();
    assert.deepEqual(second.outcomes.map((o) => [o.outcome, o.attempt]), [['gave_up', 2]]);
    const failed = await tasks.getTask(ctx, task.id);
    assert.deepEqual([failed?.status, failed?.haltCode, failed?.haltReason], ['failed', RETRIES_EXHAUSTED, 'model unavailable']);
    assert.equal((await queue.listJobs(TASK_QUEUE))[0]?.status, 'dead');
    assert.equal(calls, 2);
    await h.stop();
  });

  it('skips tasks that already finished, and never queues replays or simulations', async () => {
    const { h, tasks, workers, queue } = await boot();
    const seen: RuntimeContext[] = [];
    answering(tasks, seen);
    const live = h.kernel.createContext({ tenantId: 't1' });
    const inline = await tasks.createTask(live, { prompt: 'run by the caller' });
    await tasks.createTask(h.kernel.createContext({ tenantId: 't1', mode: 'shadow' }), { prompt: 'a replay' });
    await h.kernel.drainEvents('t1');
    assert.deepEqual((await queue.listJobs<TaskJobPayload>(TASK_QUEUE)).map((j) => j.key), [inline.id]);

    await tasks.runTask(live, inline.id);
    const report = await workers.runPending();
    assert.deepEqual(report.outcomes.map((o) => o.outcome), ['skipped']);
    assert.equal(seen.length, 1);
    await h.stop();
  });

  it('cannot boot without the workspace granting it contextIssuer', async () => {
    await assert.rejects(
      createBaseplateHarness({
        level: 'review',
        driverDefinitions: new Map<string, DriverDefinition>([
          ['store', memoryStoreDriver],
          ['bus', inprocBusDriver],
          ['queue', memoryQueueDriver],
        ]),
        kits: [tasksKit, workerPoolKit],
        levelRules: [],
      }),
      /requests contextIssuer, but the workspace does not grant it/
    );
  });

  it('does not fence-kill a live successor run when a stale final-attempt worker hits LEASE_LOST', async () => {
    const { h, tasks, workers, queue } = await boot([], { maxAttempts: 1, leaseMs: 1_000 });
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>((r) => {
      tasks.registerExecutor(async () => {
        r();
        await new Promise<void>((done) => {
          releaseFirst = done;
        });
        throw new Error('stale worker failed');
      });
    });

    const ctx = h.kernel.createContext({ tenantId: 't1' });
    const task = await tasks.createTask(ctx, { prompt: 'race' });
    await h.kernel.drainEvents('t1');

    // Start worker 1 on the only allowed attempt, then expire its lease and give the task a new open job.
    const firstPending = workers.runPending();
    await firstEntered;
    h.clock.advance(2_000);
    await queue.lease(TASK_QUEUE, { workerId: 'sweeper', limit: 1, leaseMs: 1_000 });
    await queue.enqueue({
      tenantId: 't1',
      queue: TASK_QUEUE,
      key: task.id,
      payload: { taskId: task.id, origin: { traceId: ctx.traceId, depth: 0 } },
      maxAttempts: 2,
    });

    releaseFirst();
    const report = await firstPending;
    assert.equal(report.outcomes[0]?.outcome, 'lease_lost');
    // Neither `runJob` (stale worker) nor `failAbandoned` (task has a newer open job) killed the running task.
    assert.equal((await tasks.getTask(ctx, task.id))?.status, 'running');
    await h.stop();
  });
  it('a run another executor holds (FENCE_STALE) settles the job: no retry that takes the fence back, no give-up that kills the run', async () => {
    for (const maxAttempts of [1, 2]) {
      const { h, tasks, workers, queue } = await boot([], { maxAttempts });
      tasks.registerExecutor(async () => {
        // What `tasks` throws at this worker once `neusym run --resume` (or another worker) took the run's fence
        throw Object.assign(new Error('Stale fence epoch for scope "run:x"'), { code: 'FENCE_STALE' });
      });
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
      const task = await tasks.createTask(ctx, { prompt: 'p' });
      await h.kernel.drainEvents('t1');

      const report = await workers.runPending();
      assert.deepEqual(report.outcomes.map((o) => o.outcome), ['skipped'], `maxAttempts ${maxAttempts}`);
      assert.deepEqual((await queue.listJobs(TASK_QUEUE)).map((j) => j.status), ['done']);
      assert.equal((await tasks.getTask(ctx, task.id))?.status, 'running', 'left to the executor that holds the run');
      h.clock.advance(60_000);
      assert.equal((await workers.runPending()).leased, 0, 'never leased again to take the fence back');
      assert.equal((await tasks.getTask(ctx, task.id))?.status, 'running');
      await h.stop();
    }
  });

  it('leaves a task alone whose run was picked up again after its job died', async () => {
    const { h, tasks, workers, queue } = await boot([], { maxAttempts: 1, leaseMs: 1_000 });
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let resumedEntered!: () => void;
    const entered = new Promise<void>((r) => (resumedEntered = r));
    tasks.registerExecutor(async (runCtx, t) => {
      calls++;
      if (calls === 1) throw new Error('first run broke');
      resumedEntered();
      await gate;
      return (await tasks.completeTask(runCtx, t.id, { output: 'resumed' })).task;
    });
    const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
    const task = await tasks.createTask(ctx, { prompt: 'p' });
    await h.kernel.drainEvents('t1');
    await assert.rejects(tasks.runTask(ctx, task.id), /first run broke/);

    // A worker takes the job and dies; the next lease finds the job expired on its last attempt.
    await queue.lease(TASK_QUEUE, { workerId: 'crashed', limit: 1, leaseMs: 1_000 });
    h.clock.advance(2_000);
    await queue.lease(TASK_QUEUE, { workerId: 'sweeper', limit: 1, leaseMs: 1_000 });
    assert.equal((await queue.listJobs(TASK_QUEUE))[0]?.status, 'dead');

    // Meanwhile `neusym run --resume` claims the run again and is still running it.
    h.clock.advance(1_000);
    const resumed = tasks.runTask(ctx, task.id);
    await entered;
    const report = await workers.runPending();
    assert.equal(report.leased, 0);
    assert.equal((await tasks.getTask(ctx, task.id))?.status, 'running', 'the dead job no longer speaks for the run');
    release();
    assert.equal((await resumed).status, 'completed');
    await h.stop();
  });

  it('review #47: requeues do not use up attempts, so real failures still get every retry', async () => {
    const { h, tasks, workers } = await boot([], { maxAttempts: 3, retryAfterMs: 10, maxRetryAfterMs: 10 });
    let runs = 0;
    tasks.registerExecutor(async (runCtx, t) => {
      runs++;
      if (runs === 1) return tasks.transitionTask(runCtx, t.id, 'queued', { haltCode: 'TOKENS_RESERVED', haltReason: 'busy', requeues: 1 });
      if (runs <= 3) throw new Error(`transient crash ${runs}`);
      return (await tasks.completeTask(runCtx, t.id, { output: 'done' })).task;
    });
    const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
    const task = await tasks.createTask(ctx, { prompt: 'p' });
    await h.kernel.drainEvents('t1');
    // One requeue, then two crashes: with maxAttempts 3 the third real attempt still runs.
    for (let n = 0; n < 6 && (await tasks.getTask(ctx, task.id))?.status !== 'completed'; n++) {
      await workers.runPending();
      await h.kernel.drainEvents('t1');
      h.clock.advance(1_000);
    }
    assert.equal(runs, 4);
    assert.equal((await tasks.getTask(ctx, task.id))?.status, 'completed');
    await h.stop();
  });

  it('review #47: a requeue just before the last attempt does not buy a run that throws a fresh job', async () => {
    const { h, tasks, workers } = await boot([], { maxAttempts: 2, retryAfterMs: 10, maxRetryAfterMs: 10 });
    let runs = 0;
    tasks.registerExecutor(async (runCtx, t) => {
      runs++;
      if (runs === 2) return tasks.transitionTask(runCtx, t.id, 'queued', { haltCode: 'TOKENS_RESERVED', haltReason: 'busy', requeues: 1 });
      throw new Error(`crash ${runs}`);
    });
    const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
    const task = await tasks.createTask(ctx, { prompt: 'p' });
    await h.kernel.drainEvents('t1');
    // Crash (attempt 1), requeue (not an attempt), crash (attempt 2, the last): the task fails.
    for (let n = 0; n < 8 && (await tasks.getTask(ctx, task.id))?.status !== 'failed'; n++) {
      await workers.runPending();
      await h.kernel.drainEvents('t1');
      h.clock.advance(1_000);
    }
    assert.equal((await tasks.getTask(ctx, task.id))?.status, 'failed');
    assert.equal(runs, 3, 'two real attempts and one requeue, never more');
    await h.stop();
  });

  it('a task requeued on a transient refusal keeps a job, backs off longer each time up to the ceiling, and is never failed for it', async () => {
    const { h, tasks, workers, queue } = await boot([], { maxAttempts: 2, retryAfterMs: 1_000, maxRetryAfterMs: 3_000 });
    let requeues = 0;
    tasks.registerExecutor(async (runCtx, t) => {
      if (requeues < 4) {
        requeues++;
        // What the harness does when the budget's step guard answers TOKENS_RESERVED
        return tasks.transitionTask(runCtx, t.id, 'queued', { haltCode: 'TOKENS_RESERVED', haltReason: 'busy', requeues });
      }
      return (await tasks.completeTask(runCtx, t.id, { output: 'done' })).task;
    });
    const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
    const task = await tasks.createTask(ctx, { prompt: 'p' });
    await h.kernel.drainEvents('t1');

    for (let n = 1; n <= 4; n++) {
      const report = await workers.runPending();
      assert.deepEqual(report.outcomes.map((o) => o.outcome), ['queued'], `requeue ${n}`);
      await h.kernel.drainEvents('t1');
      const stored = await tasks.getTask(ctx, task.id);
      assert.deepEqual([stored?.status, stored?.requeues], ['queued', n]);
      // Exactly one open job at every moment: a requeue gives the job back without using an attempt
      // (review #47), so it never dies for it and the task is never left without a job.
      const open = (await queue.listJobs(TASK_QUEUE)).filter((j) => j.status === 'ready' || j.status === 'leased');
      assert.equal(open.length, 1, `requeue ${n}`);
      const delay = open[0]!.availableAtMs - h.clock.nowMs();
      const base = Math.min(3_000, 1_000 * 2 ** (n - 1));
      assert.ok(delay >= base / 2 && delay <= base, `requeue ${n}: delay ${delay} outside [${base / 2}, ${base}]`);
      if (delay > 0) assert.equal((await workers.runPending()).leased, 0, 'not before its backoff');
      h.clock.advance(delay);
    }
    const last = await workers.runPending();
    assert.deepEqual(last.outcomes.map((o) => o.outcome), ['completed']);
    assert.equal((await tasks.getTask(ctx, task.id))?.status, 'completed');
    await h.stop();
  });

  it('refill: a slot that frees up takes the next ready job at once, not after the slowest job of the batch', async () => {
    const { h, tasks, workers } = await boot([], { concurrency: 2, retryAfterMs: 0, maxRetryAfterMs: 0 });
    const order: string[] = [];
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    // If refill did not run the quick task again while the slow one still runs, nothing would
    // release the slow task: the safety timer ends the wait and the order below shows it.
    const safety = setTimeout(() => releaseSlow(), 5_000);
    let quickRuns = 0;
    tasks.registerExecutor(async (runCtx, t) => {
      if (t.prompt === 'slow') {
        await slowGate;
        order.push('slow done');
        return (await tasks.completeTask(runCtx, t.id, { output: 'slow' })).task;
      }
      quickRuns++;
      if (quickRuns === 1) {
        order.push('quick requeued');
        return tasks.transitionTask(runCtx, t.id, 'queued', { haltCode: 'GUARD_COMMIT_CONFLICT', haltReason: 'race', requeues: 1 });
      }
      order.push('quick done');
      const done = (await tasks.completeTask(runCtx, t.id, { output: 'quick' })).task;
      releaseSlow();
      return done;
    });
    const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
    const slow = await tasks.createTask(ctx, { prompt: 'slow' });
    const quick = await tasks.createTask(ctx, { prompt: 'quick' });
    await h.kernel.drainEvents('t1');

    const report = await workers.runPending({ refill: true });
    clearTimeout(safety);
    assert.deepEqual(order, ['quick requeued', 'quick done', 'slow done'], 'the requeued task ran again while the slow one still ran');
    assert.equal(report.leased, 3, 'slow, quick, and quick again: every job taken counts');
    assert.deepEqual(report.outcomes.map((o) => o.outcome).sort(), ['completed', 'completed', 'queued']);
    assert.equal((await tasks.getTask(ctx, slow.id))?.status, 'completed');
    assert.equal((await tasks.getTask(ctx, quick.id))?.status, 'completed');
    await h.stop();
  });

  it('without refill, one call runs one batch: a task requeued mid-batch waits for the next call', async () => {
    const { h, tasks, workers } = await boot([], { concurrency: 2, retryAfterMs: 0, maxRetryAfterMs: 0 });
    let quickRuns = 0;
    tasks.registerExecutor(async (runCtx, t) => {
      if (t.prompt === 'quick' && ++quickRuns === 1) {
        return tasks.transitionTask(runCtx, t.id, 'queued', { haltCode: 'GUARD_COMMIT_CONFLICT', haltReason: 'race', requeues: 1 });
      }
      return (await tasks.completeTask(runCtx, t.id, { output: t.prompt })).task;
    });
    const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
    await tasks.createTask(ctx, { prompt: 'slow' });
    const quick = await tasks.createTask(ctx, { prompt: 'quick' });
    await h.kernel.drainEvents('t1');
    const first = await workers.runPending();
    assert.equal(first.leased, 2);
    assert.equal((await tasks.getTask(ctx, quick.id))?.status, 'queued');
    const second = await workers.runPending();
    assert.deepEqual(second.outcomes.map((o) => o.outcome), ['completed']);
    await h.stop();
  });

  it('a failure answering the job does not fail a task whose run ended well (waiting)', async () => {
    let failNextComplete = false;
    const queueDriver = hookedQueue({
      complete: async (next, ...args) => {
        if (failNextComplete) {
          failNextComplete = false;
          throw new Error('queue storage unavailable');
        }
        return next(...args);
      },
    });
    const { h, tasks, workers } = await boot([], { maxAttempts: 1 }, queueDriver);
    tasks.registerExecutor(async (runCtx, t) =>
      tasks.transitionTask(runCtx, t.id, 'waiting', { waitingFor: { kind: 'approval', ref: 'apr-1' } })
    );
    const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
    const task = await tasks.createTask(ctx, { prompt: 'p' });
    await h.kernel.drainEvents('t1');

    failNextComplete = true;
    const report = await workers.runPending();
    assert.deepEqual(report.outcomes.map((o) => [o.outcome, o.error]), [['skipped', 'queue storage unavailable']]);
    const stored = await tasks.getTask(ctx, task.id);
    assert.deepEqual([stored?.status, stored?.haltCode], ['waiting', undefined], 'never RETRIES_EXHAUSTED');
    await h.stop();
  });

  it('stops and awaits the heartbeat before answering the job, and redacts errors through redactor@1', async () => {
    const calls: string[] = [];
    const queueDriver = hookedQueue({
      heartbeat: async (next, ...args) => {
        calls.push('heartbeat:start');
        await sleep(40);
        calls.push('heartbeat:end');
        return next(...args);
      },
      complete: async (next, ...args) => {
        calls.push('complete');
        return next(...args);
      },
      fail: async (next, ...args) => {
        calls.push('fail');
        return next(...args);
      },
    });
    const { h, tasks, workers, queue } = await boot([secretsKit()], { maxAttempts: 1, leaseMs: 30 }, queueDriver);
    tasks.registerExecutor(async (runCtx, t) => {
      await sleep(25); // a heartbeat (every 10 ms) is in flight when the run ends
      if (t.prompt === 'leaks') throw new Error(`upstream rejected key ${SECRET}`);
      return (await tasks.completeTask(runCtx, t.id, { output: 'done' })).task;
    });
    const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });

    const answered = (call: 'complete' | 'fail') => {
      const at = calls.indexOf(call);
      assert.ok(at > 0, `${call} after a heartbeat: ${calls.join(', ')}`);
      assert.equal(calls[at - 1], 'heartbeat:end', `the heartbeat settled before ${call}: ${calls.join(', ')}`);
      assert.ok(!calls.slice(at).includes('heartbeat:start'), `no heartbeat after ${call}: ${calls.join(', ')}`);
    };

    await tasks.createTask(ctx, { prompt: 'fine' });
    await h.kernel.drainEvents('t1');
    assert.deepEqual((await workers.runPending()).outcomes.map((o) => o.outcome), ['completed']);
    answered('complete');

    calls.length = 0;
    const leaking = await tasks.createTask(ctx, { prompt: 'leaks' });
    await h.kernel.drainEvents('t1');
    const report = await workers.runPending();
    answered('fail');
    assert.deepEqual(report.outcomes.map((o) => [o.outcome, o.error]), [['gave_up', 'upstream rejected key [REDACTED]']]);
    const failed = await tasks.getTask(ctx, leaking.id);
    assert.deepEqual([failed?.haltCode, failed?.haltReason], [RETRIES_EXHAUSTED, 'upstream rejected key [REDACTED]']);
    const job = (await queue.listJobs(TASK_QUEUE)).find((j) => j.key === leaking.id);
    assert.equal(job?.lastError, 'upstream rejected key [REDACTED]');
    await h.stop();
  });

  it('roleConcurrencyCaps: capped roles share their ceiling, and the other slots stay free for other roles', async () => {
    const { h, tasks, workers } = await boot(
      [],
      { concurrency: 2, allowedRoles: ['writer', 'indexer', 'digest'], roleConcurrencyCaps: [{ roles: ['indexer', 'digest'], max: 1 }] },
      memoryQueueDriver,
      { allowedCreateRoles: ['*'] }
    );
    const running = new Map<string, number>();
    let maxBackground = 0;
    let writerBesideBackground = false;
    const background = () => (running.get('indexer') ?? 0) + (running.get('digest') ?? 0);
    tasks.registerExecutor(async (runCtx, t) => {
      const role = t.workerRole!;
      running.set(role, (running.get(role) ?? 0) + 1);
      maxBackground = Math.max(maxBackground, background());
      // Whichever queue the pool takes first, a writer and a background task share the two slots.
      if ((running.get('writer') ?? 0) > 0 && background() > 0) writerBesideBackground = true;
      await new Promise((r) => setTimeout(r, 15));
      running.set(role, running.get(role)! - 1);
      return (await tasks.completeTask(runCtx, t.id, { output: role })).task;
    });
    const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
    const created = [];
    // Background work queued first: without the cap it would take both slots.
    for (const role of ['indexer', 'digest', 'indexer', 'digest', 'writer', 'writer']) {
      created.push(await tasks.createTask(ctx, { prompt: role, workerRole: role }));
    }
    await h.kernel.drainEvents('t1');

    const report = await workers.runPending({ refill: true });
    assert.equal(report.leased, 6);
    assert.equal(maxBackground, 1, 'the capped roles together never held more than one slot');
    assert.equal(writerBesideBackground, true, 'a writer ran in the slot the cap kept free');
    for (const t of created) assert.equal((await tasks.getTask(ctx, t.id))?.status, 'completed');
    await h.stop();

    // A cap on a role the pool does not serve is refused at boot (almost always a typo).
    await assert.rejects(
      () => boot([], { allowedRoles: ['writer'], roleConcurrencyCaps: [{ roles: ['indexr'], max: 1 }] }),
      /roleConcurrencyCaps names role "indexr", which is not in allowedRoles/
    );
  });

  it('enqueues every role onto its own queue, leases only allowedRoles, and re-routes mismatched jobs', async () => {
    const { h, tasks, workers, queue } = await boot(
      [],
      { allowedRoles: ['coder'] },
      memoryQueueDriver,
      { allowedCreateRoles: ['*'] }
    );
    const ran: string[] = [];
    tasks.registerExecutor(async (runCtx, t) => {
      ran.push(t.id);
      return (await tasks.completeTask(runCtx, t.id, { output: `ran ${t.workerRole}` })).task;
    });

    const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
    const unroled = await tasks.createTask(ctx, { prompt: 'plain' });
    const coderTask = await tasks.createTask(ctx, { prompt: 'code', workerRole: 'coder' });
    const pubTask = await tasks.createTask(ctx, { prompt: 'pub', workerRole: 'publisher' });
    await h.kernel.drainEvents('t1');

    // Listener enqueued each task onto its own queue regardless of allowedRoles
    assert.equal((await queue.listJobs(TASK_QUEUE)).filter((j) => j.key === unroled.id).length, 1);
    assert.equal((await queue.listJobs(taskQueueForRole('coder'))).filter((j) => j.key === coderTask.id).length, 1);
    assert.equal((await queue.listJobs(taskQueueForRole('publisher'))).filter((j) => j.key === pubTask.id).length, 1);

    // Pool with allowedRoles: ['coder'] leases only tasks:coder (neither default nor publisher)
    const rep = await workers.runPending();
    assert.deepEqual(ran, [coderTask.id]);
    assert.equal(rep.leased, 1);
    assert.equal((await tasks.getTask(ctx, coderTask.id))?.status, 'completed');
    assert.equal((await tasks.getTask(ctx, pubTask.id))?.status, 'queued');
    assert.equal((await tasks.getTask(ctx, unroled.id))?.status, 'queued');

    // options.role refuses roles not served
    await assert.rejects(
      () => workers.runPending({ role: 'publisher' }),
      (err: unknown) => (err as { code?: unknown }).code === CODE_WORKER_ROLE_NOT_ALLOWED
    );

    // A job placed on tasks:coder whose task says publisher is re-routed to tasks:publisher and skipped without running
    const badTask = await tasks.createTask(ctx, { prompt: 'misrouted', workerRole: 'publisher' });
    // Put a mismatched job directly on tasks:coder before draining
    await queue.enqueue({
      tenantId: 't1',
      queue: taskQueueForRole('coder'),
      key: badTask.id,
      payload: { taskId: badTask.id, origin: { traceId: 'tr-1', actorId: 'u1', depth: 0 } },
      maxAttempts: 3,
    });
    const reroute = await workers.runPending({ role: 'coder' });
    assert.equal(reroute.leased, 1);
    assert.deepEqual(reroute.outcomes.map((o) => [o.outcome, o.error]), [['skipped', CODE_WORKER_ROLE_MISMATCH]]);
    assert.ok(!ran.includes(badTask.id), 'runTask must never be called for a mismatched role');
    const reroutedJobs = (await queue.listJobs(taskQueueForRole('publisher'))).filter(
      (j) => j.key === badTask.id && j.status === 'ready'
    );
    assert.equal(reroutedJobs.length, 1, 'mismatched job must be re-enqueued on its right role queue');
    await h.stop();
  });

  it('keeps role queues across requeue, wake from wait, return from reconciling, dead-job settlement, and round-robin', async () => {
    let resolver!: RuntimeHandles;
    const { h, tasks, workers, queue } = await boot(
      [resolverKit((handles) => { resolver = handles; })],
      { allowedRoles: ['alpha', 'beta'], retryAfterMs: 10, maxAttempts: 1, leaseMs: 20 },
      memoryQueueDriver,
      { allowedCreateRoles: ['*'] }
    );
    const ran: string[] = [];
    let phase = 0;
    tasks.registerExecutor(async (runCtx, t) => {
      ran.push(`${t.workerRole}:${t.id}`);
      if (t.prompt === 'lifecycle') {
        phase++;
        if (phase === 1) {
          return tasks.transitionTask(runCtx, t.id, 'queued', { haltCode: 'TOKENS_RESERVED', requeues: 1 });
        }
        if (phase === 2) {
          return tasks.transitionTask(runCtx, t.id, 'waiting', { waitingFor: { kind: 'sig', ref: 'r1' } });
        }
        if (phase === 3) {
          return tasks.transitionTask(runCtx, t.id, 'reconciling');
        }
      }
      if (t.prompt === 'abandon') {
        throw new Error('crash');
      }
      return (await tasks.completeTask(runCtx, t.id, { output: 'ok' })).task;
    });

    const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
    // 1. Round-robin across two role queues with limit: 1
    const aTask = await tasks.createTask(ctx, { prompt: 'a', workerRole: 'alpha' });
    const bTask = await tasks.createTask(ctx, { prompt: 'b', workerRole: 'beta' });
    await h.kernel.drainEvents('t1');
    const r1 = await workers.runPending({ limit: 1 });
    const r2 = await workers.runPending({ limit: 1 });
    assert.equal(r1.leased, 1);
    assert.equal(r2.leased, 1);
    assert.deepEqual(
      [r1.outcomes[0]!.taskId, r2.outcomes[0]!.taskId].sort(),
      [aTask.id, bTask.id].sort()
    );

    // 2. Requeue, wake from wait, and return from reconciling stay on tasks:alpha
    const lc = await tasks.createTask(ctx, { prompt: 'lifecycle', workerRole: 'alpha' });
    await h.kernel.drainEvents('t1');
    await workers.runPending({ role: 'alpha' }); // phase 1 -> requeued on tasks:alpha
    await h.kernel.drainEvents('t1');
    assert.equal((await queue.listJobs(taskQueueForRole('alpha'))).some((j) => j.key === lc.id && j.status === 'ready'), true);
    h.clock.advance(20);
    await workers.runPending({ role: 'alpha' }); // phase 2 -> waiting
    await h.kernel.drainEvents('t1');
    assert.equal((await tasks.getTask(ctx, lc.id))?.status, 'waiting');
    await resolver.storeFor(ctx).commit({
      events: [{ type: EVENT_SIGNAL_RESOLVED, source: 'resolver', traceId: ctx.traceId, payload: { kind: 'sig', ref: 'r1', taskId: lc.id } }],
    });
    await h.kernel.drainEvents('t1');
    assert.equal((await queue.listJobs(taskQueueForRole('alpha'))).some((j) => j.key === lc.id && j.status === 'ready'), true);
    await workers.runPending({ role: 'alpha' }); // phase 3 -> reconciling
    await h.kernel.drainEvents('t1');
    assert.equal((await tasks.getTask(ctx, lc.id))?.status, 'reconciling');
    await tasks.transitionTask(ctx, lc.id, 'queued');
    await h.kernel.drainEvents('t1');
    assert.equal((await queue.listJobs(taskQueueForRole('alpha'))).some((j) => j.key === lc.id && j.status === 'ready'), true);
    await workers.runPending({ role: 'alpha' }); // phase 4 -> completed
    assert.equal((await tasks.getTask(ctx, lc.id))?.status, 'completed');

    // 3. Dead job on a role queue is settled by failAbandoned
    const deadTask = await tasks.createTask(ctx, { prompt: 'abandon', workerRole: 'beta' });
    await h.kernel.drainEvents('t1');
    // Lease directly and let it expire so it dies on next sweep without worker-pool running it
    await queue.lease(taskQueueForRole('beta'), { workerId: 'crashed-worker', limit: 1, leaseMs: 10 });
    h.clock.advance(50);
    await workers.runPending({ role: 'beta' });
    const settled = await tasks.getTask(ctx, deadTask.id);
    assert.equal(settled?.status, 'failed');
    assert.equal(settled?.haltCode, RETRIES_EXHAUSTED);
    await h.stop();
  });

  it('looks at each dead job once however many pile up, a bounded number per call, newest first', async () => {
    const reads: string[] = [];
    const countingTasksKit: KitDefinition = {
      ...tasksKit,
      async create(handles, config) {
        const instance = await tasksKit.create(handles, config);
        const inner = instance.ports![TASKS_PORT] as TasksPort;
        const port: TasksPort = {
          ...inner,
          getTask: (ctx, taskId) => {
            reads.push(taskId);
            return inner.getTask(ctx, taskId);
          },
        };
        return { ...instance, ports: { ...instance.ports, [TASKS_PORT]: port } };
      },
    };
    const h = await createBaseplateHarness({
      level: 'review',
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['queue', memoryQueueDriver],
      ]),
      kits: [countingTasksKit, workerPoolKit],
      grants: { contextIssuer: ['worker-pool'] },
      levelRules: [],
      kitConfigs: { 'worker-pool': { maxAttempts: 1, leaseMs: 1_000 } },
    });
    try {
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const workers = h.kernel.requirePort<WorkersPort>(WORKERS_PORT);
      const queue = h.kernel.requirePort<QueueDriver>(QUEUE_PORT);
      tasks.registerExecutor(async (ctx, task) => (await tasks.completeTask(ctx, task.id, { output: 'never' })).task);

      // More dead jobs than any in-process memory of settled ids could once hold (1,000).
      const backlog = 1_200;
      for (let i = 0; i < backlog; i++) {
        await queue.enqueue<TaskJobPayload>({
          tenantId: 't1',
          queue: TASK_QUEUE,
          key: `old-${i}`,
          payload: { taskId: `old-${i}`, origin: { traceId: 'tr', depth: 0 } },
          maxAttempts: 1,
        });
      }
      for (const lease of await queue.lease<TaskJobPayload>(TASK_QUEUE, { workerId: 'w', limit: backlog, leaseMs: 1_000 })) {
        await queue.fail(lease, { error: 'boom' });
      }
      assert.equal((await queue.listJobs(TASK_QUEUE, { status: 'dead' })).length, backlog);

      // A task whose worker crashed on its last attempt dies after the backlog.
      h.clock.advance(5_000);
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
      const fresh = await tasks.createTask(ctx, { prompt: 'abandoned' });
      await h.kernel.drainEvents('t1');
      assert.equal((await queue.lease(TASK_QUEUE, { workerId: 'crashed', limit: 1, leaseMs: 1_000 })).length, 1);
      h.clock.advance(2_000);

      // The first call settles the newest death first, and reads a bounded share of the backlog.
      reads.length = 0;
      await workers.runPending();
      assert.deepEqual([(await tasks.getTask(ctx, fresh.id))?.status], ['failed']);
      const firstCallReads = reads.filter((id) => id.startsWith('old-')).length;
      assert.ok(firstCallReads > 0 && firstCallReads < backlog, `first call read ${firstCallReads} old tasks`);

      // Later calls work through the rest, each dead job once.
      for (let call = 0; call < 20 && reads.filter((id) => id.startsWith('old-')).length < backlog; call++) {
        await workers.runPending();
      }
      const oldReads = reads.filter((id) => id.startsWith('old-'));
      assert.equal(oldReads.length, backlog);
      assert.equal(new Set(oldReads).size, backlog, 'no dead job is looked at twice');

      // Once every dead job is settled, a call reads no task at all.
      reads.length = 0;
      await workers.runPending();
      await workers.runPending();
      assert.deepEqual(reads, []);
    } finally {
      await h.stop();
    }
  });
});
