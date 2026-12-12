import type { QueueJob } from '@neusym/contract-queue';
import type { TaskRecord } from '@neusym/contract-tasks';
import type { TaskJobPayload } from '@neusym/contract-workers';
import type { RuntimeContext } from '@neusym/sdk';
import { MAX_DEAD_JOBS_PER_SWEEP, REQUEUE_MARKER } from './constants.js';
import { resolveTaskPriority } from './helpers.js';
import { contextFor, contextForTask, giveUp, requeueDelay, settled, takeOrigin, tasks } from './job-runner.js';
import type { WorkerPoolRuntime } from './types.js';

/**
 * The queue's settled dead job ids, trimmed to the jobs in `dead` (the queue's whole dead listing):
 * an id the queue no longer lists is never looked up again, and one it still lists is never forgotten.
 */
export const settledIn = (rt: WorkerPoolRuntime, q: string, dead: readonly QueueJob[]): Set<string> => {
  let settledIds = rt.settledDeadJobs.get(q);
  if (settledIds === undefined) {
    settledIds = new Set<string>();
    rt.settledDeadJobs.set(q, settledIds);
  }
  if (settledIds.size > 0) {
    const listed = new Set(dead.map((job) => job.id));
    for (const id of settledIds) if (!listed.has(id)) settledIds.delete(id);
  }
  return settledIds;
};

/** Newest death first (a dead job never changes again, so `updatedAt` is when it died). */
export const newestDeathFirst = (a: QueueJob, b: QueueJob): number =>
  (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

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
 * Each dead job is looked into once per process, at most `MAX_DEAD_JOBS_PER_SWEEP` per queue and
 * call, newest death first; one whose lookup throws is looked at again on the next call.
 */
export const failAbandoned = async (
  rt: WorkerPoolRuntime,
  sweep: RuntimeContext,
  tenantId?: string,
  queues: readonly string[] = rt.servedQueues
): Promise<void> => {
  const { maxAttempts, retryAfterMs, queue } = rt;
  for (const q of queues) {
    const allDead = await queue.listAllJobs<TaskJobPayload>(sweep, q, { status: 'dead' });
    const settledIds = settledIn(rt, q, allDead);
    const dead = allDead
      .filter((job) => !settledIds.has(job.id) && (tenantId === undefined || job.tenantId === tenantId))
      .sort(newestDeathFirst)
      .slice(0, MAX_DEAD_JOBS_PER_SWEEP);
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
                delayMs: task.status === 'queued' ? requeueDelay(rt, task, lookup.nowMs()) : retryAfterMs,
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
        settledIds.add(job.id);
      } catch {
        // Looked at again on the next call.
      }
    }
  }
};
