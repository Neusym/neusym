import { EVENT_TASK_CHANGED, type TaskChangedPayload } from '@neusym/contract-tasks';
import { taskQueueForRole, type TaskJobPayload } from '@neusym/contract-workers';
import type { KitInstance } from '@neusym/sdk';
import { originOf, resolveTaskPriority } from './helpers.js';
import { notBeforeDelay, saveWakeOrigin, tasks } from './job-runner.js';
import type { WorkerPoolRuntime } from './types.js';

export function createWorkerPoolEvents(rt: WorkerPoolRuntime): NonNullable<KitInstance['events']> {
  const { maxAttempts, retryAfterMs, queue } = rt;
  return {
    [EVENT_TASK_CHANGED]: async (ev, ctx) => {
      const changed = (ev.payload ?? {}) as Partial<TaskChangedPayload>;
      if (changed.status !== 'queued' || typeof changed.taskId !== 'string') return;
      // Replays and simulations run where they were started (evals runs its shadow tasks itself).
      if ((ev.mode ?? 'live') !== 'live') return;
      const task = await tasks(rt).getTask(ctx, changed.taskId);
      if (!task) return;
      const origin = originOf(ev);
      const payload: TaskJobPayload = { taskId: task.id, origin };
      const priority = resolveTaskPriority(rt, task);
      // Consumer `kit:worker-pool` is shared across all workspaces on one DB: enqueue on the
      // task's own role queue regardless of which roles this pool serves.
      const enq = await queue.enqueue(ctx, {
        tenantId: ev.tenantId,
        queue: taskQueueForRole(task.workerRole),
        key: task.id,
        payload,
        priority,
        ...(changed.haltCode !== undefined || task.notBefore !== undefined
          ? { delayMs: Math.max(changed.haltCode !== undefined ? retryAfterMs : 0, notBeforeDelay(task, ctx.nowMs())) }
          : {}),
        maxAttempts,
      });
      if (enq.deduplicated) {
        await saveWakeOrigin(rt, ctx, task.id, origin);
      }
    },
  };
}
