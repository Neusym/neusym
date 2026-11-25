import {
  PLATFORM_CONTEXT_TENANT,
  QUEUE_CONTRACT,
  QUEUE_PORT,
  type JobLease,
  type QueueJob,
  type QueuePlatformKitPort,
} from '@nsym/contract-queue';
import { SECRETS_CONTRACT, SECRETS_PORT, type SecretsPort } from '@nsym/contract-secrets';
import {
  EVENT_TASK_CHANGED,
  isTerminalTaskStatus,
  TASKS_CONTRACT,
  TASKS_EVENTS,
  TASKS_PORT,
  type TaskChangedPayload,
  type TaskRecord,
  type TasksPort,
} from '@nsym/contract-tasks';
import {
  CODE_WORKER_ROLE_MISMATCH,
  CODE_WORKER_ROLE_NOT_ALLOWED,
  TASK_QUEUE,
  taskQueueForRole,
  WORKERS_CONTRACT,
  WORKERS_PORT,
  type RunPendingOptions,
  type TaskJobPayload,
  type TaskOrigin,
  type WorkersPort,
  type WorkOutcome,
  type WorkReport,
} from '@nsym/contract-workers';
import { stableHash, type KitDefinition, type KitManifest, type RuntimeContext, type StoredEvent } from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const WORKER_POOL_KIT: KitManifest = kitJson as KitManifest;

/** `haltCode` of a task whose run kept throwing until the worker gave up. */
export const RETRIES_EXHAUSTED = 'RETRIES_EXHAUSTED';
/** Bound on remembered dead job ids so long-running watchers do not grow without limit. */
const MAX_SETTLED_DEAD_JOBS = 1_000;
/**
 * Starts the `lastError` of a job given back because its task is `queued` again (requeued on a
 * transient refusal, or woken while the job was leased) rather than because its run failed. When
 * such a job dies (it had no attempts left), `failAbandoned` gives the task a fresh job instead of
 * failing it.
 */
const REQUEUE_MARKER = '[requeued] ';
/** Doubling stops here; the delay is capped by `maxRetryAfterMs` long before. */
const MAX_BACKOFF_DOUBLINGS = 30;
/**
 * With `refill`, how often a pool that has a free slot looks for a job that became ready in the
 * meantime (a requeue whose backoff ran out) while other jobs still run.
 */
const REFILL_POLL_MS = 500;

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const codeOf = (err: unknown): string | undefined => {
  const code = (err as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' && code.length > 0 ? code : undefined;
};
const isLeaseLost = (err: unknown): boolean => codeOf(err) === 'LEASE_LOST';
const isFenceStale = (err: unknown): boolean => codeOf(err) === 'FENCE_STALE';
const isNonRetryable = (err: unknown): boolean => (err as { retryable?: unknown } | undefined)?.retryable === false;
const retryAfterMsOf = (err: unknown): number | undefined => {
  const v = (err as { retryAfterMs?: unknown } | undefined)?.retryAfterMs;
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined;
};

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
    const roleServed = (task: TaskRecord): boolean =>
      task.workerRole === undefined ? serveDefault : allowedRoles.includes(task.workerRole);
    let nextQueueIndex = 0;
    const issueContext = handles.issueContext;
    if (!issueContext) {
      throw new Error('worker-pool runs queued tasks under contexts it issues: grant it "contextIssuer" in workspace.json "grants".');
    }
    // review #2: context-first and tenant-bound. `lease`, `heartbeat`, `complete`, `fail` and
    // `listAllJobs` cross tenants and are there for this kit only because it holds `contextIssuer`;
    // it calls them under the context of its sweep (`runPending`), which acts for no tenant.
    const queue = handles.requirePort<QueuePlatformKitPort>(QUEUE_PORT);
    const tasks = (): TasksPort => handles.requirePort<TasksPort>(TASKS_PORT);
    const redact = (ctx: RuntimeContext | undefined, text: string): string => {
      if (!ctx) return text;
      const secrets = handles.getPort<SecretsPort>(SECRETS_PORT);
      return secrets ? secrets.redactText(ctx, text) : text;
    };
    /** Latest waking origin seen while a task already had an open job; consumed if re-enqueued in `finish`. */
    const latestWakeOrigin = new Map<string, TaskOrigin>();
    const wakeKey = (tenantId: string, taskId: string): string => `${tenantId}\u0000${taskId}`;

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

    /**
     * The context a task's run gets: the job's origin (trace, cause, depth, session, capture) acting
     * for the actor the task was created for. A task woken by `signal.resolved` was queued in the
     * resolver's delivery, so the origin names the resolver (the approver), whose rights the run must
     * never get.
     */
    const contextForTask = (tenantId: string, origin: TaskOrigin, task: TaskRecord, lookup: RuntimeContext): RuntimeContext => {
      if (task.actorId === origin.actorId) return lookup;
      const { actorId: _queuedBy, ...rest } = origin;
      return contextFor(tenantId, { ...rest, ...(task.actorId !== undefined ? { actorId: task.actorId } : {}) });
    };

    /**
     * How long a task that is `queued` again waits before its next lease. A task woken while its job
     * was leased (no `haltCode`) runs at once; one requeued on a transient refusal backs off
     * exponentially with its `requeues` count, up to `maxRetryAfterMs`, with jitter so runs contending
     * for one scope spread out.
     */
    const requeueDelay = (task: TaskRecord): number => {
      if (task.haltCode === undefined) return 0;
      const n = Math.max(1, task.requeues ?? 1);
      const base = Math.min(maxRetryAfterMs, retryAfterMs * 2 ** Math.min(n - 1, MAX_BACKOFF_DOUBLINGS));
      // Jitter from the task and its requeue count, not a random source: kits stay deterministic
      // (replays and tests reproduce it), and different tasks still spread across the window.
      const jitter = parseInt(stableHash([task.id, n]).slice(0, 8), 16) / 0xffffffff;
      return Math.round(base / 2 + jitter * (base / 2));
    };

    /** A task nothing more is owed to: finished, gone, parked on a signal, or waiting on reconciliation. */
    const settled = (task: TaskRecord | undefined): boolean =>
      task !== undefined &&
      (isTerminalTaskStatus(task.status) || task.status === 'waiting' || task.status === 'reconciling');

    /**
     * Answers the job once its run ended (or there was nothing to run). A task that is `queued` again
     * keeps this job: it is given back (`fail` with the requeue marker) to be leased after the
     * backoff, never completed and enqueued anew, so there is no moment with the task queued and no
     * job behind it. A job with no attempts left dies instead, and `failAbandoned` gives the task a
     * fresh one. The job is answered under `sweep`; a fresh job is enqueued under `ctx`, the job tenant's.
     */
    const finish = async (sweep: RuntimeContext, held: JobLease<TaskJobPayload>, ctx: RuntimeContext): Promise<void> => {
      const { taskId } = held.job.payload;
      const after = await tasks().getTask(ctx, taskId);
      if (after?.status === 'queued') {
        // review #47: a requeue is not a failed attempt; giving the job back keeps its attempts.
        await queue.fail(sweep, held, {
          error: `${REQUEUE_MARKER}${after.haltCode ?? 'woken while its job was leased'}`,
          retryAfterMs: requeueDelay(after),
          requeue: true,
        });
        return;
      }
      await queue.complete(sweep, held);
      // review #44: a wake that landed after the read above was deduplicated against this job,
      // which is now complete. Read again: a task queued now has no job behind it, so it gets one
      // (a wake after the completion already has its own job, and this enqueue folds into it).
      const now = await tasks().getTask(ctx, taskId);
      if (now?.status === 'queued') {
        const tenantId = held.job.tenantId;
        await queue.enqueue(ctx, {
          tenantId,
          queue: held.job.queue,
          key: taskId,
          payload: { taskId, origin: takeOrigin(tenantId, taskId, held.job.payload.origin) },
          ...(now.haltCode !== undefined ? { delayMs: requeueDelay(now) } : {}),
          maxAttempts,
        });
      }
    };

    /** Marks a task failed after its job used every attempt (or hit a non-retryable refusal); already finished or gone is fine. */
    const giveUp = async (
      ctx: RuntimeContext,
      taskId: string,
      error: string,
      runId?: string,
      haltCode: string = RETRIES_EXHAUSTED
    ): Promise<void> => {
      try {
        const failCtx: RuntimeContext = {
          ...ctx,
          taskId,
          ...(runId !== undefined ? { runId } : {}),
        };
        await tasks().transitionTask(failCtx, taskId, 'failed', {
          haltCode,
          haltReason: redact(failCtx, error),
        });
      } catch {
        // Already finished some other way: leave it as it is.
      }
    };

    /** The origin a task's next run continues: the latest wake folded into its open job, else the job's own. */
    const takeOrigin = (tenantId: string, taskId: string, fallback: TaskOrigin): TaskOrigin => {
      const key = wakeKey(tenantId, taskId);
      const origin = latestWakeOrigin.get(key) ?? fallback;
      latestWakeOrigin.delete(key);
      return origin;
    };

    /** Runs one leased task; never throws (every way it can end is an outcome). The job is answered under `sweep`. */
    const runJob = async (sweep: RuntimeContext, lease: JobLease<TaskJobPayload>): Promise<WorkOutcome> => {
      const { taskId } = lease.job.payload;
      const origin = takeOrigin(lease.job.tenantId, taskId, lease.job.payload.origin);
      const base = { tenantId: lease.job.tenantId, taskId, jobId: lease.job.id, attempt: lease.job.attempts };
      // review #47: a requeue gives the job back without counting an attempt, so the last attempt is
      // the last real try whatever came before it.
      const lastAttempt = lease.job.attempts >= lease.job.maxAttempts;
      let held = lease;
      let ctx: RuntimeContext | undefined;
      let activeRunId: string | undefined;
      let heartbeatStopped = false;
      let heartbeatInFlight: Promise<void> | undefined;
      // Keep the lease while the run goes on; a lost heartbeat surfaces when the job is answered.
      const heartbeat = setInterval(() => {
        if (heartbeatStopped || heartbeatInFlight) return;
        heartbeatInFlight = queue
          .heartbeat(sweep, held, leaseMs)
          .then(
            (renewed) => {
              held = renewed;
            },
            () => undefined
          )
          .finally(() => {
            heartbeatInFlight = undefined;
          });
      }, Math.max(1, Math.floor(leaseMs / 3)));
      heartbeat.unref?.();

      /** Stops renewing and waits for a renewal in flight, so the job is answered with the latest lease. */
      const stopHeartbeat = async (): Promise<void> => {
        if (heartbeatStopped) return;
        heartbeatStopped = true;
        clearInterval(heartbeat);
        await heartbeatInFlight;
      };

      try {
        const lookup = contextFor(lease.job.tenantId, origin);
        ctx = lookup;
        const task = await tasks().getTask(lookup, taskId);
        // Finished, gone, or waiting (a signal queues it again): nothing to run now.
        if (!task || settled(task)) {
          await stopHeartbeat();
          await finish(sweep, held, lookup);
          return { ...base, outcome: 'skipped' };
        }
        const rightQueue = taskQueueForRole(task.workerRole);
        if (!roleServed(task) || lease.job.queue !== rightQueue) {
          await queue.enqueue(lookup, {
            tenantId: lease.job.tenantId,
            queue: rightQueue,
            key: taskId,
            payload: { taskId, origin },
            maxAttempts,
          });
          await stopHeartbeat();
          await queue.complete(sweep, held);
          return { ...base, outcome: 'skipped', error: CODE_WORKER_ROLE_MISMATCH };
        }
        activeRunId = task.activeRunId;
        ctx = contextForTask(lease.job.tenantId, origin, task, lookup);
        let final: TaskRecord;
        try {
          // `queued` starts the run; `running` resumes it from its checkpoint (a worker stopped mid-run).
          final = await tasks().runTask(ctx, taskId);
        } catch (err) {
          if (isLeaseLost(err)) throw err;
          await stopHeartbeat();
          const error = redact(ctx, messageOf(err));
          // Always answer the queue lease BEFORE transitioning the task: if another worker already
          // took over this lease, the answer throws `LEASE_LOST` and we never fence-kill the live run.
          if (isFenceStale(err)) {
            // Another executor (`nsym run --resume`, or a worker that took the job over) holds the
            // run's fence: the run is theirs. The job is settled, not failed: failing it would lease
            // it again and take the fence back, or, on its last attempt, leave a dead job that
            // `failAbandoned` would fail the task for, killing the live run.
            await finish(sweep, held, ctx);
            return { ...base, outcome: 'skipped', error };
          }
          if (isNonRetryable(err)) {
            // A provider decision (e.g. 4xx client error or content filter) will not succeed on
            // retry: settle the lease immediately and fail the task so metered budgets are not burned.
            await queue.complete(sweep, held);
            const latest = await tasks().getTask(ctx, taskId).catch(() => undefined);
            if (settled(latest)) return { ...base, outcome: 'skipped', error };
            await giveUp(ctx, taskId, error, latest?.activeRunId ?? activeRunId, codeOf(err) ?? 'NON_RETRYABLE_ERROR');
            return { ...base, outcome: 'gave_up', error };
          }
          if (lastAttempt) {
            await queue.fail(sweep, held, { error });
            const latest = await tasks().getTask(ctx, taskId).catch(() => undefined);
            if (settled(latest)) return { ...base, outcome: 'skipped', error };
            await giveUp(ctx, taskId, error, latest?.activeRunId ?? activeRunId);
            return { ...base, outcome: 'gave_up', error };
          }
          const errorHintMs = retryAfterMsOf(err);
          const effectiveDelayMs =
            errorHintMs !== undefined ? Math.min(maxRetryAfterMs, Math.max(retryAfterMs, errorHintMs)) : retryAfterMs;
          await queue.fail(sweep, held, { error, retryAfterMs: effectiveDelayMs });
          return { ...base, outcome: 'retry', error };
        }
        // Outside the run's try: a failure answering the job is the worker's own, not the run's.
        await stopHeartbeat();
        await finish(sweep, held, ctx);
        return { ...base, outcome: final.status };
      } catch (err) {
        await stopHeartbeat();
        if (isLeaseLost(err)) return { ...base, outcome: 'lease_lost' };
        // The worker's own step failed (store or queue): give the job back for another try, or, on
        // its last attempt, fail the task too, so it is not left `running` with no job behind it.
        // A task that is waiting, finished, or queued again is not failed: its run ended well.
        const error = redact(ctx, messageOf(err));
        const latest = ctx ? await tasks().getTask(ctx, taskId).catch(() => undefined) : undefined;
        const queuedAgain = latest?.status === 'queued';
        try {
          await queue.fail(
            sweep,
            held,
            queuedAgain
              ? { error: `${REQUEUE_MARKER}${error}`, retryAfterMs: requeueDelay(latest) }
              : { error, retryAfterMs }
          );
        } catch (failErr) {
          if (isLeaseLost(failErr)) return { ...base, outcome: 'lease_lost' };
        }
        if (settled(latest)) return { ...base, outcome: 'skipped', error };
        if (lastAttempt && ctx && !queuedAgain) {
          await giveUp(ctx, taskId, error, latest?.activeRunId ?? activeRunId);
          return { ...base, outcome: 'gave_up', error };
        }
        return { ...base, outcome: 'retry', error };
      } finally {
        clearInterval(heartbeat);
      }
    };

    /** Bounded set of dead jobs this pool has already looked at (their task is finished, or has a newer job). */
    const settledDeadJobs = new Set<string>();
    const markDeadSettled = (jobId: string): void => {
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
    const movedOnSince = async (lookup: RuntimeContext, task: TaskRecord, job: QueueJob<TaskJobPayload>): Promise<boolean> => {
      const diedAtMs = Date.parse(job.updatedAt);
      if (Number.isNaN(diedAtMs)) return false;
      if (Date.parse(task.updatedAt) > diedAtMs) return true;
      if (task.activeRunId === undefined) return false;
      const run = await tasks().getRun(lookup, task.activeRunId);
      return run !== undefined && Date.parse(run.updatedAt) > diedAtMs;
    };

    /**
     * Settles the tasks of jobs that died without a worker answering them: a worker that crashed (or
     * stalled past its lease) on the job's last attempt leaves the job `dead` when the next lease
     * finds it expired, and the task `running` or `queued` with nothing left to run it; that task is
     * failed. A job that died while given back for a requeue gets a fresh job instead. The dead job's
     * tenant is known only from the job, so this lists every tenant's (`listAllJobs`, under `sweep`).
     */
    const failAbandoned = async (
      sweep: RuntimeContext,
      tenantId?: string,
      queues: readonly string[] = servedQueues
    ): Promise<void> => {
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
              const lookup = contextFor(job.tenantId, job.payload.origin);
              const task = await tasks().getTask(lookup, taskId);
              if (task && !settled(task)) {
                if (job.lastError?.startsWith(REQUEUE_MARKER)) {
                  // Not a failure: the task still wants running. Until this enqueue succeeds the dead
                  // job stays unsettled and is looked at again on the next call.
                  const origin = takeOrigin(job.tenantId, taskId, job.payload.origin);
                  await queue.enqueue(lookup, {
                    tenantId: job.tenantId,
                    queue: q,
                    key: taskId,
                    payload: { taskId, origin },
                    delayMs: task.status === 'queued' ? requeueDelay(task) : retryAfterMs,
                    maxAttempts,
                  });
                } else if (!(await movedOnSince(lookup, task, job))) {
                  await giveUp(
                    contextForTask(job.tenantId, job.payload.origin, task, lookup),
                    taskId,
                    job.lastError ?? 'The job used all its attempts.',
                    task.activeRunId
                  );
                }
              }
            }
            markDeadSettled(job.id);
          } catch {
            // Looked at again on the next call.
          }
        }
      }
    };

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
          const start = nextQueueIndex % servedQueues.length;
          nextQueueIndex = (start + 1) % servedQueues.length;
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
          outcomes = await Promise.all(leases.map((lease) => runJob(sweep, lease)));
        } else {
          // Keep up to `maxLimit` jobs running: a slot that frees up (a run ended, or was requeued)
          // takes the next ready job at once instead of waiting for the slowest job of a batch.
          outcomes = [];
          const running = new Set<Promise<void>>();
          const start = (lease: JobLease<TaskJobPayload>): void => {
            leased++;
            const run: Promise<void> = runJob(sweep, lease)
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
        await failAbandoned(sweep, options.tenantId, options.role !== undefined ? queuesToPoll : servedQueues);
        return { leased, outcomes };
      },
    };

    return {
      ports: { [WORKERS_PORT]: workers },
      events: {
        [EVENT_TASK_CHANGED]: async (ev, ctx) => {
          const changed = (ev.payload ?? {}) as Partial<TaskChangedPayload>;
          if (changed.status !== 'queued' || typeof changed.taskId !== 'string') return;
          // Replays and simulations run where they were started (evals runs its shadow tasks itself).
          if ((ev.mode ?? 'live') !== 'live') return;
          const task = await tasks().getTask(ctx, changed.taskId);
          if (!task) return;
          const origin = originOf(ev);
          const payload: TaskJobPayload = { taskId: task.id, origin };
          // Consumer `kit:worker-pool` is shared across all workspaces on one DB: enqueue on the
          // task's own role queue regardless of which roles this pool serves.
          const enq = await queue.enqueue(ctx, {
            tenantId: ev.tenantId,
            queue: taskQueueForRole(task.workerRole),
            key: task.id,
            payload,
            ...(changed.haltCode !== undefined ? { delayMs: retryAfterMs } : {}),
            maxAttempts,
          });
          if (enq.deduplicated) {
            latestWakeOrigin.set(wakeKey(ev.tenantId, task.id), origin);
          }
        },
      },
    };
  },
};

export function createWorkerPoolKit(): KitDefinition {
  return workerPoolKit;
}

export default workerPoolKit;
