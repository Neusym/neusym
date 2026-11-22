import { QUEUE_CONTRACT, QUEUE_PORT, type JobLease, type QueueEngine } from '@nsym/contract-queue';
import {
  EVENT_TASK_CHANGED,
  isTerminalTaskStatus,
  TASKS_CONTRACT,
  TASKS_EVENTS,
  TASKS_PORT,
  type TaskChangedPayload,
  type TasksPort,
} from '@nsym/contract-tasks';
import {
  TASK_QUEUE,
  WORKERS_CONTRACT,
  WORKERS_PORT,
  type RunPendingOptions,
  type TaskJobPayload,
  type TaskOrigin,
  type WorkersPort,
  type WorkOutcome,
  type WorkReport,
} from '@nsym/contract-workers';
import type { KitDefinition, KitManifest, RuntimeContext, StoredEvent } from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const WORKER_POOL_KIT: KitManifest = kitJson as KitManifest;

/** `haltCode` of a task whose run kept throwing until the worker gave up. */
export const RETRIES_EXHAUSTED = 'RETRIES_EXHAUSTED';

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const isLeaseLost = (err: unknown): boolean => (err as { code?: unknown } | undefined)?.code === 'LEASE_LOST';

/** The origin a queued task's run continues: the kernel-stamped envelope of its `queued` event. */
function originOf(ev: StoredEvent): TaskOrigin {
  return {
    traceId: ev.traceId,
    depth: ev.depth ?? 0,
    ...(ev.actorId !== undefined ? { actorId: ev.actorId } : {}),
    ...(ev.causationId !== undefined ? { causationId: ev.causationId } : {}),
    ...(ev.sessionId !== undefined ? { sessionId: ev.sessionId } : {}),
    ...(ev.capture !== undefined ? { capture: ev.capture } : {}),
  };
}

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
    ports: [WORKERS_CONTRACT, TASKS_CONTRACT, QUEUE_CONTRACT],
    events: TASKS_EVENTS,
  },
  create(handles, config) {
    const concurrency = config.concurrency as number;
    const leaseMs = config.leaseMs as number;
    const maxAttempts = config.maxAttempts as number;
    const retryAfterMs = config.retryAfterMs as number;
    const issueContext = handles.issueContext;
    if (!issueContext) {
      throw new Error('worker-pool runs queued tasks under contexts it issues: grant it "contextIssuer" in workspace.json "grants".');
    }
    const queue = handles.requirePort<QueueEngine>(QUEUE_PORT);
    const tasks = (): TasksPort => handles.requirePort<TasksPort>(TASKS_PORT);

    const contextFor = (tenantId: string, origin: TaskOrigin): RuntimeContext =>
      issueContext({
        tenantId,
        traceId: origin.traceId,
        eventDepth: origin.depth,
        ...(origin.actorId !== undefined ? { actorId: origin.actorId } : {}),
        ...(origin.causationId !== undefined ? { causationId: origin.causationId } : {}),
        ...(origin.sessionId !== undefined ? { sessionId: origin.sessionId } : {}),
        ...(origin.capture !== undefined ? { capture: origin.capture } : {}),
      });

    /** Runs one leased task; never throws (every way it can end is an outcome). */
    const runJob = async (lease: JobLease<TaskJobPayload>): Promise<WorkOutcome> => {
      const { taskId, origin } = lease.job.payload;
      const base = { tenantId: lease.job.tenantId, taskId, jobId: lease.job.id, attempt: lease.job.attempts };
      let held = lease;
      // Keep the lease while the run goes on; a lost heartbeat surfaces when the job is answered.
      const heartbeat = setInterval(() => {
        queue.heartbeat(held, leaseMs).then(
          (renewed) => {
            held = renewed;
          },
          () => undefined
        );
      }, Math.max(1, Math.floor(leaseMs / 3)));
      heartbeat.unref?.();

      try {
        const ctx = contextFor(lease.job.tenantId, origin);
        const task = await tasks().getTask(ctx, taskId);
        // Finished, gone, or waiting (a signal queues it again): nothing to run now.
        if (!task || isTerminalTaskStatus(task.status) || task.status === 'waiting') {
          await queue.complete(held);
          return { ...base, outcome: 'skipped' };
        }
        try {
          // `queued` starts the run; `running` resumes it from its checkpoint (a worker stopped mid-run).
          const final = await tasks().runTask(ctx, taskId);
          await queue.complete(held);
          return { ...base, outcome: final.status };
        } catch (err) {
          const error = messageOf(err);
          if (isLeaseLost(err)) throw err;
          if (lease.job.attempts >= lease.job.maxAttempts) {
            try {
              await tasks().transitionTask(ctx, taskId, 'failed', { haltCode: RETRIES_EXHAUSTED, haltReason: error });
            } catch {
              // Already finished some other way: leave it as it is.
            }
            await queue.fail(held, { error });
            return { ...base, outcome: 'gave_up', error };
          }
          await queue.fail(held, { error, retryAfterMs });
          return { ...base, outcome: 'retry', error };
        }
      } catch (err) {
        if (isLeaseLost(err)) return { ...base, outcome: 'lease_lost' };
        // The worker's own step failed (store or queue): give the job back for another try.
        const error = messageOf(err);
        try {
          await queue.fail(held, { error, retryAfterMs });
        } catch (failErr) {
          if (isLeaseLost(failErr)) return { ...base, outcome: 'lease_lost' };
        }
        return { ...base, outcome: 'retry', error };
      } finally {
        clearInterval(heartbeat);
      }
    };

    const workers: WorkersPort = {
      async runPending(options: RunPendingOptions = {}): Promise<WorkReport> {
        const leases = await queue.lease<TaskJobPayload>(TASK_QUEUE, {
          workerId: options.workerId ?? handles.ids.next('worker'),
          limit: options.limit ?? concurrency,
          leaseMs,
        });
        const outcomes = await Promise.all(leases.map(runJob));
        return { leased: leases.length, outcomes };
      },
    };

    return {
      ports: { [WORKERS_PORT]: workers },
      events: {
        [EVENT_TASK_CHANGED]: async (ev) => {
          const changed = (ev.payload ?? {}) as Partial<TaskChangedPayload>;
          if (changed.status !== 'queued' || typeof changed.taskId !== 'string') return;
          // Replays and simulations run where they were started (evals runs its shadow tasks itself).
          if ((ev.mode ?? 'live') !== 'live') return;
          const payload: TaskJobPayload = { taskId: changed.taskId, origin: originOf(ev) };
          // One open job per task: a repeated delivery finds the job already queued.
          await queue.enqueue({ tenantId: ev.tenantId, queue: TASK_QUEUE, key: changed.taskId, payload, maxAttempts });
        },
      },
    };
  },
};

export function createWorkerPoolKit(): KitDefinition {
  return workerPoolKit;
}

export default workerPoolKit;
