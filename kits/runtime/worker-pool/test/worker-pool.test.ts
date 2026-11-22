import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { QUEUE_PORT, type QueueEngine } from '@nsym/contract-queue';
import { TASKS_PORT, type TasksPort } from '@nsym/contract-tasks';
import { TASK_QUEUE, WORKERS_PORT, type TaskJobPayload, type WorkersPort } from '@nsym/contract-workers';
import inprocBusEngine from '@nsym/engine-bus-inproc';
import memoryQueueEngine from '@nsym/engine-queue-memory';
import memoryStoreEngine from '@nsym/engine-store-memory';
import tasksKit from '@nsym/kit-tasks';
import {
  EMPTY_CONFIG_SCHEMA,
  type EngineDefinition,
  type KitDefinition,
  type RuntimeContext,
  type RuntimeHandles,
} from '@nsym/sdk';
import { createBaseplateHarness } from '@nsym/testkit';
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

async function boot(extraKits: readonly KitDefinition[] = [], workerConfig?: Record<string, unknown>) {
  const h = await createBaseplateHarness({
    level: 'review',
    engineDefinitions: new Map<string, EngineDefinition>([
      ['store', memoryStoreEngine],
      ['bus', inprocBusEngine],
      ['queue', memoryQueueEngine],
    ]),
    kits: [tasksKit, workerPoolKit, ...extraKits],
    grants: { contextIssuer: ['worker-pool'] },
    levelRules: [],
    ...(workerConfig ? { kitConfigs: { 'worker-pool': workerConfig } } : {}),
  });
  return {
    h,
    tasks: h.kernel.requirePort<TasksPort>(TASKS_PORT),
    workers: h.kernel.requirePort<WorkersPort>(WORKERS_PORT),
    queue: h.kernel.requirePort<QueueEngine>(QUEUE_PORT),
  };
}

/** An executor that records the context it ran under and answers at once. */
function answering(tasks: TasksPort, seen: RuntimeContext[]) {
  tasks.registerExecutor(async (ctx, task) => {
    seen.push(ctx);
    return (await tasks.completeTask(ctx, task.id, { output: 'done' })).task;
  });
}

describe('@nsym/kit-worker-pool (queued tasks run by workers under their origin)', () => {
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
        engineDefinitions: new Map<string, EngineDefinition>([
          ['store', memoryStoreEngine],
          ['bus', inprocBusEngine],
          ['queue', memoryQueueEngine],
        ]),
        kits: [tasksKit, workerPoolKit],
        levelRules: [],
      }),
      /requests contextIssuer, but the workspace does not grant it/
    );
  });
});
