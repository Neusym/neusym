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
  const hold = (q: string, n: number): void => {
    const next = (rt.heldByQueue.get(q) ?? 0) + n;
    if (next > 0) rt.heldByQueue.set(q, next);
    else rt.heldByQueue.delete(q);
  };
  /** How many more jobs queue `q` may give this pool now under `roleConcurrencyCaps` (Infinity: no cap). */
  const capRoom = (q: string): number => {
    let room = Number.POSITIVE_INFINITY;
    for (const cap of rt.roleCaps) {
      if (!cap.queues.has(q)) continue;
      let held = 0;
      for (const capped of cap.queues) held += rt.heldByQueue.get(capped) ?? 0;
      room = Math.min(room, Math.max(0, cap.max - held));
    }
    return room;
  };
  /** Runs one leased job: a task, or a deferred kit job when it came from a kind's queue. */
  const trackRun = (
    lease: JobLease<unknown>,
    sweep: ReturnType<typeof issueContext>
  ): Promise<{ readonly task: WorkOutcome } | { readonly job: JobOutcome }> =>
    (isJobQueue(lease.job.queue)
      ? tracked(runKitJob(rt, sweep, lease as JobLease<KitJobPayload>)).then((job) => ({ job }))
      : tracked(runJob(rt, sweep, lease as JobLease<TaskJobPayload>)).then((task) => ({ task }))
    ).finally(() => hold(lease.job.queue, -1));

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
          if (n - leases.length <= 0) break;
          // A capped role group takes no more than its room; the other queues still get their turn.
          const remaining = Math.min(n - leases.length, capRoom(q));
          if (remaining <= 0) continue;
          const batch = await queue.lease<unknown>(sweep, q, {
            workerId,
            limit: remaining,
            leaseMs,
            fairness,
            ...(perTenantMaxConcurrency !== undefined ? { maxPerTenant: perTenantMaxConcurrency } : {}),
            ...(options.tenantId !== undefined ? { tenantId: options.tenantId } : {}),
          });
          // Held from the lease, so a concurrent pass sees them before they start; released when each ends.
          hold(q, batch.length);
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
