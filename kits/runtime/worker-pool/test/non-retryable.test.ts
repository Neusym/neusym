import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  EVENT_TASK_CHANGED,
  TASKS_PORT,
  type TaskRecord,
  type TasksPort,
} from '@neusym/contract-tasks';
import { WORKERS_PORT, type WorkersPort } from '@neusym/contract-workers';
import inprocBusEngine from '@neusym/engine-bus-inproc';
import memoryQueueEngine from '@neusym/engine-queue-memory';
import memoryStoreEngine from '@neusym/engine-store-memory';
import type { EngineDefinition } from '@neusym/sdk';
import { bootKitInIsolation } from '@neusym/testkit';
import workerPoolKit from '../src/index.js';

describe('@neusym/kit-worker-pool non-retryable error fast-fail', () => {
  it('settles the job immediately without burning retries when runTask throws a retryable:false error', async () => {
    const tasksMap = new Map<string, TaskRecord>();
    let runAttempts = 0;

    const tasksPort: TasksPort = {
      registerExecutor() {},
      async checkCreateTask() {},
      async createTask(ctx, input) {
        const task: TaskRecord = {
          id: input.id ?? ctx.nextId('task'),
          tenantId: ctx.tenantId,
          actorId: ctx.actorId,
          status: 'queued',
          prompt: input.prompt,
          contextItems: input.contextItems ?? [],
          createdAt: ctx.nowIso(),
          updatedAt: ctx.nowIso(),
        };
        tasksMap.set(task.id, task);
        return task;
      },
      async getTask(_ctx, taskId) {
        return tasksMap.get(taskId);
      },
      async runTask() {
        runAttempts++;
        throw Object.assign(new Error('Provider refused request (400)'), {
          code: 'MODEL_HTTP_CLIENT_ERROR',
          retryable: false,
        });
      },
      async saveCheckpoint() {
        throw new Error('unused');
      },
      async transitionTask(_ctx, taskId, status, patch = {}) {
        const t = tasksMap.get(taskId)!;
        t.status = status;
        if (patch.haltCode !== undefined) t.haltCode = patch.haltCode;
        if (patch.haltReason !== undefined) t.haltReason = patch.haltReason;
        return t;
      },
      async completeTask() {
        throw new Error('unused');
      },
      async getRun() {
        return undefined;
      },
      async getLatestRunForTask() {
        return undefined;
      },
    };

    const harness = await bootKitInIsolation(workerPoolKit, {
      kitConfig: { maxAttempts: 5, retryAfterMs: 0 },
      grants: { contextIssuer: ['worker-pool'] },
      engineDefinitions: new Map<string, EngineDefinition>([
        ['store', memoryStoreEngine],
        ['bus', inprocBusEngine],
        ['queue', memoryQueueEngine],
      ]),
      stubPorts: { [TASKS_PORT]: tasksPort },
    });

    try {
      const ctx = harness.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
      const task = await tasksPort.createTask(ctx, { prompt: 'Bad request' });
      await harness.store.commit({
        tenantId: 't1',
        events: [
          {
            type: EVENT_TASK_CHANGED,
            source: 'tasks',
            traceId: ctx.traceId,
            actorId: ctx.actorId,
            payload: { taskId: task.id, status: 'queued' },
          },
        ],
      });
      await harness.kernel.drainEvents();

      const workers = harness.kernel.requirePort<WorkersPort>(WORKERS_PORT);
      const first = await workers.runPending();
      assert.equal(first.outcomes.length, 1);
      assert.equal(first.outcomes[0]!.outcome, 'gave_up');
      assert.equal(runAttempts, 1);
      assert.equal(tasksMap.get(task.id)!.status, 'failed');
      assert.equal(tasksMap.get(task.id)!.haltCode, 'MODEL_HTTP_CLIENT_ERROR');

      // Second poll finds zero jobs left (never retried).
      const second = await workers.runPending();
      assert.equal(second.leased, 0);
      assert.equal(runAttempts, 1);
    } finally {
      await harness.stop();
    }
  });
});
