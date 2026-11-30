import { PLATFORM_CONTEXT_TENANT, type JobLease } from '@neusym/contract-queue';
import {
  CODE_WORKER_ROLE_NOT_ALLOWED,
  taskQueueForRole,
  type DrainWorkersOptions,
  type DrainWorkersResult,
  type RunPendingOptions,
  type TaskJobPayload,
  type WorkersPort,
  type WorkOutcome,
  type WorkReport,
} from '@neusym/contract-workers';
import { failAbandoned } from './abandoned.js';
import { DEFAULT_DRAIN_TIMEOUT_MS, REFILL_POLL_MS } from './constants.js';
import { runJob } from './job-runner.js';
import type { WorkerPoolRuntime } from './types.js';

export function createWorkersPort(rt: WorkerPoolRuntime): WorkersPort {
  const { handles, concurrency, perTenantMaxConcurrency, fairness, leaseMs, servedQueues, issueContext, queue, inFlightRuns } = rt;
  const trackRun = (lease: JobLease<TaskJobPayload>, sweep: ReturnType<typeof issueContext>): Promise<WorkOutcome> => {
    const p = runJob(rt, sweep, lease);
    inFlightRuns.add(p);
    void p.finally(() => {
      inFlightRuns.delete(p);
    });
    return p;
  };

  const workers: WorkersPort = {
    async runPending(options: RunPendingOptions = {}): Promise<WorkReport> {
      if (rt.draining) {
        return { leased: 0, outcomes: [] };
      }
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
      const sweep = issueContext({ tenantId: PLATFORM_CONTEXT_TENANT });
      const workerId = options.workerId ?? handles.ids.next('worker');
      const maxLimit = options.limit ?? concurrency;
      const leaseUpTo = async (n: number): Promise<JobLease<TaskJobPayload>[]> => {
        if (rt.draining) return [];
        const leases: JobLease<TaskJobPayload>[] = [];
        for (const q of queuesToPoll) {
          const remaining = n - leases.length;
          if (remaining <= 0) break;
          const batch = await queue.lease<TaskJobPayload>(sweep, q, {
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
      let outcomes: WorkOutcome[];
      if (!options.refill) {
        const leases = await leaseUpTo(maxLimit);
        leased = leases.length;
        outcomes = await Promise.all(leases.map((lease) => trackRun(lease, sweep)));
      } else {
        outcomes = [];
        const running = new Set<Promise<void>>();
        const start = (lease: JobLease<TaskJobPayload>): void => {
          leased++;
          const run: Promise<void> = trackRun(lease, sweep)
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
          if (rt.draining) continue;
          const free = maxLimit - running.size;
          if (free > 0) for (const lease of await leaseUpTo(free)) start(lease);
        }
      }
      await failAbandoned(rt, sweep, options.tenantId, options.role !== undefined ? queuesToPoll : servedQueues);
      return { leased, outcomes };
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
