import { QUEUE_CONTRACT, QUEUE_PORT, type QueuePlatformKitPort } from '@nsym/contract-queue';
import { SECRETS_CONTRACT } from '@nsym/contract-secrets';
import { TASKS_CONTRACT, TASKS_EVENTS } from '@nsym/contract-tasks';
import { TASK_QUEUE, taskQueueForRole, WORKERS_CONTRACT, WORKERS_PORT, type TaskOrigin } from '@nsym/contract-workers';
import type { KitDefinition } from '@nsym/sdk';
import { WORKER_POOL_KIT } from './constants.js';
import { createWorkerPoolEvents } from './events.js';
import { createWorkersPort } from './port.js';
import type { WorkerPoolRuntime } from './types.js';

export { RETRIES_EXHAUSTED, WORKER_POOL_KIT } from './constants.js';

/**
 * Runs tasks from a durable queue instead of in the caller. A task that becomes `queued` (created, or
 * woken from a wait) is put on `queue@1` with the origin of its `queued` event; `workers@1`
 * `runPending` leases jobs and runs each task through `tasks@1` under a context the kernel issues from
 * that origin (this kit's `contextIssuer` grant), so the run acts for the same actor, continues the
 * same trace, and its events extend the same event chain (and its depth limit) as the work that
 * queued it. A run that throws keeps its checkpoint and is retried; the task fails after `maxAttempts`.
 */
export const workerPoolKit: KitDefinition = {
  manifest: WORKER_POOL_KIT,
  contracts: {
    ports: [WORKERS_CONTRACT, TASKS_CONTRACT, QUEUE_CONTRACT, SECRETS_CONTRACT],
    events: TASKS_EVENTS,
  },
  create(handles, config) {
    const concurrency = config.concurrency as number;
    const leaseMs = config.leaseMs as number;
    const maxAttempts = config.maxAttempts as number;
    const retryAfterMs = config.retryAfterMs as number;
    const maxRetryAfterMs = Math.max(retryAfterMs, config.maxRetryAfterMs as number);
    const allowedRoles = [...new Set((config.allowedRoles as readonly string[] | undefined) ?? [])];
    const serveDefault = (config.serveDefaultQueue as boolean | undefined) ?? allowedRoles.length === 0;
    const servedQueues: readonly string[] = [
      ...(serveDefault ? [TASK_QUEUE] : []),
      ...allowedRoles.map((role) => taskQueueForRole(role)),
    ];
    if (servedQueues.length === 0) {
      throw new Error('worker-pool: must serve at least one queue (configure allowedRoles or serveDefaultQueue: true).');
    }
    const issueContext = handles.issueContext;
    if (!issueContext) {
      throw new Error('worker-pool runs queued tasks under contexts it issues: grant it "contextIssuer" in workspace.json "grants".');
    }
    // review #2: context-first and tenant-bound. `lease`, `heartbeat`, `complete`, `fail` and
    // `listAllJobs` cross tenants and are there for this kit only because it holds `contextIssuer`;
    // it calls them under the context of its sweep (`runPending`), which acts for no tenant.
    const queue = handles.requirePort<QueuePlatformKitPort>(QUEUE_PORT);
    /** Latest waking origin seen while a task already had an open job; consumed if re-enqueued in `finish`. */
    const latestWakeOrigin = new Map<string, TaskOrigin>();

    /** Bounded set of dead jobs this pool has already looked at (their task is finished, or has a newer job). */
    const settledDeadJobs = new Set<string>();

    const rt: WorkerPoolRuntime = {
      handles,
      concurrency,
      leaseMs,
      maxAttempts,
      retryAfterMs,
      maxRetryAfterMs,
      allowedRoles,
      serveDefault,
      servedQueues,
      nextQueueIndex: 0,
      issueContext,
      queue,
      latestWakeOrigin,
      settledDeadJobs,
    };
    const workers = createWorkersPort(rt);

    return {
      ports: { [WORKERS_PORT]: workers },
      events: createWorkerPoolEvents(rt),
    };
  },
};

export function createWorkerPoolKit(): KitDefinition {
  return workerPoolKit;
}

export default workerPoolKit;
