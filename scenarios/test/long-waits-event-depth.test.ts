import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SCHEDULER_PORT, type SchedulerPort } from '@neusym/contract-scheduler';
import { POINT_TASK_COMPLETE, TASKS_POINTS, TASKS_PORT, type TaskRecord, type TasksPort } from '@neusym/contract-tasks';
import { WORKERS_PORT, type WorkersPort } from '@neusym/contract-workers';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryQueueDriver from '@neusym/driver-queue-memory';
import memoryStoreDriver from '@neusym/driver-store-memory';
import budgetKit from '@neusym/kit-budget';
import schedulerKit from '@neusym/kit-scheduler';
import tasksKit from '@neusym/kit-tasks';
import toolGatewayKit from '@neusym/kit-tool-gateway';
import workerPoolKit from '@neusym/kit-worker-pool';
import type { DriverDefinition, KitDefinition } from '@neusym/sdk';
import { createBaseplateHarness, FakeClock } from '@neusym/testkit';

// What wakes a task (a timer it set, work it started) is a consequence of its own last run, some hops
// deeper in its event chain. A task run by workers that continued from there started deeper after every
// wait, and at the kernel's event depth limit its next wake was refused: it stayed `waiting` for good
// with no sign, at the fifth timer.

const TENANT = 't1';
const WAITS = 15;

const allowComplete: KitDefinition = {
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
    configSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  contracts: { points: TASKS_POINTS },
  create: () => ({ guards: { allow: () => ({ decision: 'allow' as const }) } }),
};

/** A workspace whose `main` tasks wait `WAITS` times, each on a timer or on a task they start. */
async function boot(on: 'timer' | 'task') {
  const clock = new FakeClock();
  const h = await createBaseplateHarness({
    clock,
    level: 'draft',
    levelRules: [],
    driverDefinitions: new Map<string, DriverDefinition>([
      ['store', memoryStoreDriver],
      ['bus', inprocBusDriver],
      ['queue', memoryQueueDriver],
    ]),
    kits: [tasksKit, budgetKit, schedulerKit, toolGatewayKit, workerPoolKit, allowComplete],
    grants: { contextIssuer: ['scheduler', 'worker-pool'] },
  });
  const ctx = h.kernel.createContext({ tenantId: TENANT, actorId: 'person' });
  const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
  const scheduler = h.kernel.requirePort<SchedulerPort>(SCHEDULER_PORT);
  const workers = h.kernel.requirePort<WorkersPort>(WORKERS_PORT);
  let waits = 0;
  tasks.registerExecutor(async (c, task) => {
    // Work a waiting task started: its timer answers the task that waits for it.
    if (task.prompt.startsWith('child:')) {
      const [, ref, parent] = task.prompt.split(':');
      await scheduler.scheduleTimer(c, { id: ref!, delayMs: 0, taskId: parent! });
      return (await tasks.completeTask(c, task.id, { output: 'done' })).task;
    }
    if (waits >= WAITS) return (await tasks.completeTask(c, task.id, { output: 'done' })).task;
    const ref = `wait-${++waits}`;
    if (on === 'timer') await scheduler.scheduleTimer(c, { id: ref, delayMs: 1_000, taskId: task.id });
    else await tasks.createTask(c, { prompt: `child:${ref}:${task.id}` });
    return tasks.transitionTask(c, task.id, 'waiting', { waitingFor: { kind: 'timer', ref } });
  });
  /** Delivers events, runs queued work and fires due timers, as a host does, `rounds` times. */
  const work = async (rounds: number) => {
    for (let i = 0; i < rounds; i++) {
      await h.kernel.drainEvents(TENANT);
      await workers.runPending({});
      clock.advance(1_000);
      await h.kernel.requirePort<{ fireDue(): Promise<unknown> }>('timers@1').fireDue();
    }
    await h.kernel.drainEvents(TENANT);
  };
  const queuedDepths = async (taskId: string) =>
    (await h.kernel.readEvents(TENANT, {}))
      .filter((e) => e.type === 'task.changed' && (e.payload as { taskId?: string; status?: string }).taskId === taskId)
      .filter((e) => (e.payload as { status?: string }).status === 'queued')
      .map((e) => e.depth ?? 0);
  return { h, ctx, tasks, work, queuedDepths, waits: () => waits };
}

/** Sets a field of a stored record, past the kits. */
async function patchStored(h: Awaited<ReturnType<typeof boot>>['h'], collection: string, id: string, patch: Record<string, unknown>) {
  const doc = (await h.store.get(TENANT, collection, id))!;
  await h.store.commit({
    tenantId: TENANT,
    writes: [{ kind: 'put', collection, id, data: { ...(doc.data as Record<string, unknown>), ...patch }, expectedVersion: doc.version }],
  });
}

describe('A task that waits many times and the event depth limit', () => {
  for (const on of ['timer', 'task'] as const) {
    it(`wakes from all ${WAITS} waits on a ${on}, each time at the same depth`, async () => {
      const { h, ctx, tasks, work, queuedDepths, waits } = await boot(on);
      try {
        const { id } = await tasks.createTask(ctx, { prompt: 'main' });
        await work(WAITS * 4);
        const task = (await tasks.getTask(ctx, id)) as TaskRecord;
        assert.equal(waits(), WAITS);
        assert.equal(task.status, 'completed');
        assert.deepEqual(await queuedDepths(id), [0, ...Array.from({ length: WAITS }, () => 1)]);
        assert.deepEqual(await h.kernel.listDeliveryFailures(TENANT), []);
      } finally {
        await h.stop();
      }
    });
  }

  it('keeps a new place, deeper, when the budget of the first is used up', async () => {
    const { h, ctx, tasks, work, queuedDepths, waits } = await boot('timer');
    try {
      const { id } = await tasks.createTask(ctx, { prompt: 'main' });
      await work(3);
      const first = (await tasks.getTask(ctx, id))!.chain!;
      assert.equal(first.depth, 0);
      const anchor = (await h.store.get(TENANT, '__event_chain_anchors', first.anchorId))!.data as { budget: number };
      await patchStored(h, '__event_chain_anchors', first.anchorId, { used: anchor.budget });

      await work(WAITS * 2);
      const task = (await tasks.getTask(ctx, id))!;
      assert.equal(waits(), WAITS);
      assert.equal(task.status, 'completed');
      assert.notEqual(task.chain!.anchorId, first.anchorId);
      const depths = await queuedDepths(id);
      assert.ok(task.chain!.depth > first.depth, 'a task that wakes itself without end is still stopped in the end');
      assert.equal(depths.at(-1), task.chain!.depth + 1);
    } finally {
      await h.stop();
    }
  });

  it('goes on from a shallower place when a person wakes it', async () => {
    const { h, tasks, work, queuedDepths } = await boot('timer');
    try {
      const deep = h.kernel.createContext({ tenantId: TENANT, actorId: 'person', eventDepth: 5 });
      const person = h.kernel.createContext({ tenantId: TENANT, actorId: 'person' });
      const { id } = await tasks.createTask(deep, { prompt: 'main' });
      await tasks.transitionTask(deep, id, 'running');
      await tasks.transitionTask(deep, id, 'waiting', { waitingFor: { kind: 'external.answer', ref: 'q1' } });
      assert.equal((await tasks.getTask(person, id))!.chain!.depth, 5);

      await tasks.resolveExternalSignal!(person, { kind: 'external.answer', ref: 'q1', resolutionId: 'a1' });
      await h.kernel.drainEvents(TENANT);
      assert.deepEqual(await queuedDepths(id), [5, 1]);
      assert.equal((await tasks.getTask(person, id))!.chain, undefined, 'its next wait keeps the shallower place');

      await work(2);
      assert.equal((await tasks.getTask(person, id))!.chain!.depth, 1);
    } finally {
      await h.stop();
    }
  });
});
