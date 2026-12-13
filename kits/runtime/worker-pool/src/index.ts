import { JOBS_CONTRACT, JOBS_PORT } from '@neusym/contract-jobs';
import {
  QUEUE_CONTRACT,
  QUEUE_PORT,
  type QueueFairnessMode,
  type QueuePlatformKitPort,
} from '@neusym/contract-queue';
import { REDACTOR_CONTRACT } from '@neusym/contract-redactor';
import { TASKS_CONTRACT, TASKS_EVENTS, type TaskUrgency } from '@neusym/contract-tasks';
import { TASK_QUEUE, taskQueueForRole, WORKERS_CONTRACT, WORKERS_PORT } from '@neusym/contract-workers';
import type { KitDefinition } from '@neusym/sdk';
import { DEFAULT_PRIORITY_BY_URGENCY, WORKER_POOL_KIT } from './constants.js';
import { createWorkerPoolEvents } from './events.js';
import { createJobsPort, stopJobs } from './kit-jobs.js';
import { createWorkersPort } from './port.js';
import type { WorkerPoolRuntime } from './types.js';

export { RETRIES_EXHAUSTED, WORKER_POOL_KIT } from './constants.js';

export const workerPoolKit: KitDefinition = {
  manifest: WORKER_POOL_KIT,
  contracts: {
    ports: [WORKERS_CONTRACT, JOBS_CONTRACT, TASKS_CONTRACT, QUEUE_CONTRACT, REDACTOR_CONTRACT],
    events: TASKS_EVENTS,
  },
  create(handles, config) {
    const concurrency = config.concurrency as number;
    const perTenantMaxConcurrency =
      typeof config.perTenantMaxConcurrency === 'number' ? config.perTenantMaxConcurrency : undefined;
    const fairness = ((config.fairness as QueueFairnessMode | undefined) ?? 'fifo');
    const rawUrgencyMap = (config.priorityByUrgency as Partial<Record<TaskUrgency, number>> | undefined) ?? {};
    const priorityByUrgency: Readonly<Record<TaskUrgency, number>> = {
      low: rawUrgencyMap.low ?? DEFAULT_PRIORITY_BY_URGENCY.low,
      normal: rawUrgencyMap.normal ?? DEFAULT_PRIORITY_BY_URGENCY.normal,
      high: rawUrgencyMap.high ?? DEFAULT_PRIORITY_BY_URGENCY.high,
      critical: rawUrgencyMap.critical ?? DEFAULT_PRIORITY_BY_URGENCY.critical,
    };
    const leaseMs = config.leaseMs as number;
    const maxAttempts = config.maxAttempts as number;
    const retryAfterMs = config.retryAfterMs as number;
    const maxRetryAfterMs = Math.max(retryAfterMs, config.maxRetryAfterMs as number);
    const jobMaxAttempts = config.jobMaxAttempts as number;
    const jobRetryAfterMs = config.jobRetryAfterMs as number;
    const jobMaxRetryAfterMs = Math.max(jobRetryAfterMs, config.jobMaxRetryAfterMs as number);
    const allowedRoles = [...new Set((config.allowedRoles as readonly string[] | undefined) ?? [])];
    const serveDefault = (config.serveDefaultQueue as boolean | undefined) ?? allowedRoles.length === 0;
    const servedQueues: readonly string[] = [
      ...(serveDefault ? [TASK_QUEUE] : []),
      ...allowedRoles.map((role) => taskQueueForRole(role)),
    ];
    if (servedQueues.length === 0) {
      throw new Error('worker-pool: must serve at least one queue (configure allowedRoles or serveDefaultQueue: true).');
    }
    const roleCaps = ((config.roleConcurrencyCaps as readonly { roles: readonly string[]; max: number }[] | undefined) ?? []).map((cap) => {
      for (const role of cap.roles) {
        // A cap on a role the pool does not serve would hold nothing: almost always a typo.
        if (!allowedRoles.includes(role)) {
          throw new Error(`worker-pool: roleConcurrencyCaps names role "${role}", which is not in allowedRoles.`);
        }
      }
      return { queues: new Set(cap.roles.map((role) => taskQueueForRole(role))), max: cap.max };
    });
    const issueContext = handles.issueContext;
    if (!issueContext) {
      throw new Error('worker-pool runs queued tasks under contexts it issues: grant it "contextIssuer" in workspace.json "grants".');
    }
    const queue = handles.requirePort<QueuePlatformKitPort>(QUEUE_PORT);
    const settledDeadJobs = new Map<string, Set<string>>();
    const inFlightRuns = new Set<Promise<unknown>>();

    const rt: WorkerPoolRuntime = {
      handles,
      concurrency,
      ...(perTenantMaxConcurrency !== undefined ? { perTenantMaxConcurrency } : {}),
      fairness,
      priorityByUrgency,
      leaseMs,
      maxAttempts,
      retryAfterMs,
      maxRetryAfterMs,
      allowedRoles,
      serveDefault,
      servedQueues,
      roleCaps,
      heldByQueue: new Map(),
      nextQueueIndex: 0,
      draining: false,
      inFlightRuns,
      issueContext,
      queue,
      settledDeadJobs,
      jobMaxAttempts,
      jobRetryAfterMs,
      jobMaxRetryAfterMs,
      jobKinds: new Map(),
      jobRegistrations: new Map(),
      jobRegistrationClosed: false,
      stopped: false,
    };
    const workers = createWorkersPort(rt);

    return {
      ports: { [WORKERS_PORT]: workers, [JOBS_PORT]: createJobsPort(rt) },
      events: createWorkerPoolEvents(rt),
      stop() {
        // Every token stops deferring; jobs already queued stay for the next start.
        stopJobs(rt);
      },
    };
  },
};

export function createWorkerPoolKit(): KitDefinition {
  return workerPoolKit;
}

export default workerPoolKit;
