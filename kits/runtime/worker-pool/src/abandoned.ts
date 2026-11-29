import type { QueueJob } from '@nsym/contract-queue';
import type { TaskRecord } from '@nsym/contract-tasks';
import type { TaskJobPayload } from '@nsym/contract-workers';
import type { RuntimeContext } from '@nsym/sdk';
import { MAX_SETTLED_DEAD_JOBS, REQUEUE_MARKER } from './constants.js';
import { resolveTaskPriority } from './helpers.js';
import { contextFor, contextForTask, giveUp, requeueDelay, settled, takeOrigin, tasks } from './job-runner.js';
import type { WorkerPoolRuntime } from './types.js';

export const markDeadSettled = (rt: WorkerPoolRuntime, jobId: string): void => {
  const { settledDeadJobs } = rt;
  if (settledDeadJobs.size >= MAX_SETTLED_DEAD_JOBS) {
    const oldest = settledDeadJobs.values().next().value;
    if (oldest !== undefined) settledDeadJobs.delete(oldest);
  }
  settledDeadJobs.add(jobId);
};

/**
 * Whether the task or its run changed after `job` died: someone else (another executor resuming
 * the run, a new job) has picked it up since, so the dead job says nothing about it any more.
 */
export const movedOnSince = async (rt: WorkerPoolRuntime, lookup: RuntimeContext, task: TaskRecord, job: QueueJob<TaskJobPayload>): Promise<boolean> => {
  const diedAtMs = Date.parse(job.updatedAt);
  if (Number.isNaN(diedAtMs)) return false;
  if (Date.parse(task.updatedAt) > diedAtMs) return true;
  if (task.activeRunId === undefined) return false;
  const run = await tasks(rt).getRun(lookup, task.activeRunId);
  return run !== undefined && Date.parse(run.updatedAt) > diedAtMs;
};

/**
 * Settles the tasks of jobs that died without a worker answering them: a worker that crashed (or
 * stalled past its lease) on the job's last attempt leaves the job `dead` when the next lease
 * finds it expired, and the task `running` or `queued` with nothing left to run it; that task is
 * failed. A job that died while given back for a requeue gets a fresh job instead. The dead job's
 * tenant is known only from the job, so this lists every tenant's (`listAllJobs`, under `sweep`).
 */
export const failAbandoned = async (
  rt: WorkerPoolRuntime,
  sweep: RuntimeContext,
  tenantId?: string,
  queues: readonly string[] = rt.servedQueues
): Promise<void> => {
  const { maxAttempts, retryAfterMs, queue, settledDeadJobs } = rt;
  for (const q of queues) {
    const dead = (await queue.listAllJobs<TaskJobPayload>(sweep, q, { status: 'dead' })).filter(
      (job) => !settledDeadJobs.has(job.id) && (tenantId === undefined || job.tenantId === tenantId)
    );
    if (dead.length === 0) continue;
    const openKeys = new Set<string>();
    for (const status of ['ready', 'leased'] as const) {
      for (const job of await queue.listAllJobs(sweep, q, { status })) {
        openKeys.add(`${job.tenantId}\u0000${job.key}`);
      }
    }
    for (const job of dead) {
      const { taskId } = job.payload;
      try {
        // A task with a newer open job is run by that job.
        if (!openKeys.has(`${job.tenantId}\u0000${job.key}`)) {
          const lookup = contextFor(rt, job.tenantId, job.payload.origin);
          const task = await tasks(rt).getTask(lookup, taskId);
          if (task && !settled(task)) {
            if (job.lastError?.startsWith(REQUEUE_MARKER)) {
              // Not a failure: the task still wants running. Until this enqueue succeeds the dead
              // job stays unsettled and is looked at again on the next call.
              const origin = await takeOrigin(rt, lookup, taskId, job.payload.origin);
              await queue.enqueue(lookup, {
                tenantId: job.tenantId,
                queue: q,
                key: taskId,
                payload: { taskId, origin },
                priority: resolveTaskPriority(rt, task),
                delayMs: task.status === 'queued' ? requeueDelay(rt, task) : retryAfterMs,
                maxAttempts,
              });
            } else if (!(await movedOnSince(rt, lookup, task, job))) {
              await giveUp(
                rt,
                contextForTask(rt, job.tenantId, job.payload.origin, task, lookup),
                taskId,
                job.lastError ?? 'The job used all its attempts.',
                task.activeRunId
              );
            }
          }
        }
        markDeadSettled(rt, job.id);
      } catch {
        // Looked at again on the next call.
      }
    }
  }
};
