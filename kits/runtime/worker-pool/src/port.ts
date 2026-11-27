import { PLATFORM_CONTEXT_TENANT, type JobLease } from '@nsym/contract-queue';
import {
  CODE_WORKER_ROLE_NOT_ALLOWED,
  taskQueueForRole,
  type RunPendingOptions,
  type TaskJobPayload,
  type WorkersPort,
  type WorkOutcome,
  type WorkReport,
} from '@nsym/contract-workers';
import { failAbandoned } from './abandoned.js';
import { REFILL_POLL_MS } from './constants.js';
import { runJob } from './job-runner.js';
import type { WorkerPoolRuntime } from './types.js';

export function createWorkersPort(rt: WorkerPoolRuntime): WorkersPort {
  const { handles, concurrency, leaseMs, servedQueues, issueContext, queue } = rt;
  const workers: WorkersPort = {
    async runPending(options: RunPendingOptions = {}): Promise<WorkReport> {
      let queuesToPoll: readonly string[];
      if (options.role !== undefined) {
        const targetQueue = taskQueueForRole(options.role);
        if (!servedQueues.includes(targetQueue)) {
          throw Object.assign(
            new Error(`worker-pool does not serve role "${options.role}".`),
            { code: CODE_WORKER_ROLE_NOT_ALLOWED }
          );
        }
        queuesToPoll = [targetQueue];
      } else {
        const start = rt.nextQueueIndex % servedQueues.length;
        rt.nextQueueIndex = (start + 1) % servedQueues.length;
        queuesToPoll = [...servedQueues.slice(start), ...servedQueues.slice(0, start)];
      }
      // The host calls this with no context, and the lease takes queued tasks of every tenant: the
      // kernel issues the sweep a context of the platform's own, which acts for no tenant.
      const sweep = issueContext({ tenantId: PLATFORM_CONTEXT_TENANT });
      const workerId = options.workerId ?? handles.ids.next('worker');
      const maxLimit = options.limit ?? concurrency;
      const leaseUpTo = async (n: number): Promise<JobLease<TaskJobPayload>[]> => {
        const leases: JobLease<TaskJobPayload>[] = [];
        for (const q of queuesToPoll) {
          const remaining = n - leases.length;
          if (remaining <= 0) break;
          const batch = await queue.lease<TaskJobPayload>(sweep, q, {
            workerId,
            limit: remaining,
            leaseMs,
            ...(options.tenantId !== undefined ? { tenantId: options.tenantId } : {}),
          });
          leases.push(...batch);
        }
        return leases;
      };

      let leased = 0;
      let outcomes: WorkOutcome[];
      if (!options.refill) {
        const leases = await leaseUpTo(maxLimit);
        leased = leases.length;
        outcomes = await Promise.all(leases.map((lease) => runJob(rt, sweep, lease)));
      } else {
        // Keep up to `maxLimit` jobs running: a slot that frees up (a run ended, or was requeued)
        // takes the next ready job at once instead of waiting for the slowest job of a batch.
        outcomes = [];
        const running = new Set<Promise<void>>();
        const start = (lease: JobLease<TaskJobPayload>): void => {
          leased++;
          const run: Promise<void> = runJob(rt, sweep, lease)
            .then((outcome) => {
              outcomes.push(outcome);
            })
            .finally(() => {
              running.delete(run);
            });
          running.add(run);
        };
        for (const lease of await leaseUpTo(maxLimit)) start(lease);
        while (running.size > 0) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const poll = new Promise<void>((resolve) => {
            timer = setTimeout(resolve, REFILL_POLL_MS);
            timer.unref?.();
          });
          try {
            await Promise.race([...running, poll]);
          } finally {
            clearTimeout(timer);
          }
          const free = maxLimit - running.size;
          if (free > 0) for (const lease of await leaseUpTo(free)) start(lease);
        }
      }
      // After leasing, which is when expired jobs on their last attempt are marked dead.
      await failAbandoned(rt, sweep, options.tenantId, options.role !== undefined ? queuesToPoll : servedQueues);
      return { leased, outcomes };
    },
  };
  return workers;
}
