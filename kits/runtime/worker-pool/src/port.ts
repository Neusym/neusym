import type { KitJobPayload } from '@neusym/contract-jobs';
import { PLATFORM_CONTEXT_TENANT, type JobLease } from '@neusym/contract-queue';
import {
  CODE_WORKER_ROLE_NOT_ALLOWED,
  taskQueueForRole,
  type DrainWorkersOptions,
  type DrainWorkersResult,
  type JobOutcome,
  type RunPendingOptions,
  type TaskJobPayload,
  type WorkersPort,
  type WorkOutcome,
  type WorkReport,
} from '@neusym/contract-workers';
import { failAbandoned } from './abandoned.js';
import { DEFAULT_DRAIN_TIMEOUT_MS, REFILL_POLL_MS } from './constants.js';
import { runJob } from './job-runner.js';
import { isJobQueue, registeredJobQueues, runKitJob, settleDeadKitJobs } from './kit-jobs.js';
import type { WorkerPoolRuntime } from './types.js';

export function createWorkersPort(rt: WorkerPoolRuntime): WorkersPort {
  const { handles, concurrency, perTenantMaxConcurrency, fairness, leaseMs, servedQueues, issueContext, queue, inFlightRuns } = rt;
  const tracked = <T>(p: Promise<T>): Promise<T> => {
    inFlightRuns.add(p);
    void p.finally(() => {
      inFlightRuns.delete(p);
    });
    return p;
  };
  /** Runs one leased job: a task, or a deferred kit job when it came from a kind's queue. */
  const trackRun = (
    lease: JobLease<unknown>,
    sweep: ReturnType<typeof issueContext>
  ): Promise<{ readonly task: WorkOutcome } | { readonly job: JobOutcome }> =>
    isJobQueue(lease.job.queue)
      ? tracked(runKitJob(rt, sweep, lease as JobLease<KitJobPayload>)).then((job) => ({ job }))
      : tracked(runJob(rt, sweep, lease as JobLease<TaskJobPayload>)).then((task) => ({ task }));

  const workers: WorkersPort = {
    async runPending(options: RunPendingOptions = {}): Promise<WorkReport> {
      // Work has begun: job runners are wired while the workspace starts, never later.
      rt.jobRegistrationClosed = true;
      if (rt.draining) {
        return { leased: 0, outcomes: [] };
      }
      if (options.only === 'jobs' && options.role !== undefined) {
        throw new Error('runPending: "role" leases a task queue, so it cannot be combined with only: "jobs".');
      }
      const runTasks = options.only !== 'jobs';
      const runJobs = options.only !== 'tasks' && options.role === undefined;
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
        // Task queues and the registered kinds' job queues take turns being leased first.
        const pollable = [...(runTasks ? servedQueues : []), ...(runJobs ? registeredJobQueues(rt) : [])];
        if (pollable.length === 0) return { leased: 0, outcomes: [] };
        const start = rt.nextQueueIndex % pollable.length;
        rt.nextQueueIndex = (start + 1) % pollable.length;
        queuesToPoll = [...pollable.slice(start), ...pollable.slice(0, start)];
      }
      const sweep = issueContext({ tenantId: PLATFORM_CONTEXT_TENANT });
      const workerId = options.workerId ?? handles.ids.next('worker');
      const maxLimit = options.limit ?? concurrency;
      const leaseUpTo = async (n: number): Promise<JobLease<unknown>[]> => {
        if (rt.draining) return [];
        const leases: JobLease<unknown>[] = [];
        for (const q of queuesToPoll) {
          const remaining = n - leases.length;
          if (remaining <= 0) break;
          const batch = await queue.lease<unknown>(sweep, q, {
            workerId,
            limit: remaining,
            leaseMs,
            fairness,
            ...(perTenantMaxConcurrency !== undefined ? { maxPerTenant: perTenantMaxConcurrency } : {}),
            ...(options.tenantId !== undefined ? { tenantId: options.tenantId } : {}),
          });
          leases.push(...batch);
        }
        return leases;
      };

      let leased = 0;
      const outcomes: WorkOutcome[] = [];
      const jobOutcomes: JobOutcome[] = [];
      const record = (ended: { readonly task: WorkOutcome } | { readonly job: JobOutcome }): void => {
        if ('task' in ended) outcomes.push(ended.task);
        else jobOutcomes.push(ended.job);
      };
      if (!options.refill) {
        const leases = await leaseUpTo(maxLimit);
        leased = leases.length;
        for (const ended of await Promise.all(leases.map((lease) => trackRun(lease, sweep)))) record(ended);
      } else {
        const running = new Set<Promise<void>>();
        const start = (lease: JobLease<unknown>): void => {
          leased++;
          const run: Promise<void> = trackRun(lease, sweep)
            .then((ended) => {
              record(ended);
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
          if (rt.draining) continue;
          const free = maxLimit - running.size;
          if (free > 0) for (const lease of await leaseUpTo(free)) start(lease);
        }
      }
      if (runTasks) {
        await failAbandoned(rt, sweep, options.tenantId, options.role !== undefined ? queuesToPoll : servedQueues);
      }
      if (runJobs) jobOutcomes.push(...(await settleDeadKitJobs(rt, sweep, options.tenantId)));
      return { leased, outcomes, ...(jobOutcomes.length > 0 ? { jobOutcomes } : {}) };
    },

    async drain(options: DrainWorkersOptions = {}): Promise<DrainWorkersResult> {
      rt.draining = true;
      const timeoutMs = Math.max(0, Math.floor(options.timeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS));
      if (inFlightRuns.size === 0) {
        return { drained: true, remainingInFlight: 0 };
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs);
        timer.unref?.();
      });
      try {
        while (inFlightRuns.size > 0) {
          const snapshot = [...inFlightRuns];
          const winner = await Promise.race([
            Promise.allSettled(snapshot).then(() => 'settled' as const),
            timeout,
          ]);
          if (winner === 'timeout') break;
        }
      } finally {
        clearTimeout(timer);
      }
      return {
        drained: inFlightRuns.size === 0,
        remainingInFlight: inFlightRuns.size,
      };
    },
  };
  return workers;
}
