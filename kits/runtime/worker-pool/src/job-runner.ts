import type { JobLease } from '@nsym/contract-queue';
import { SECRETS_PORT, type SecretsPort } from '@nsym/contract-secrets';
import { isTerminalTaskStatus, TASKS_PORT, type TaskRecord, type TasksPort } from '@nsym/contract-tasks';
import {
  CODE_WORKER_ROLE_MISMATCH,
  taskQueueForRole,
  type TaskJobPayload,
  type TaskOrigin,
  type WorkOutcome,
} from '@nsym/contract-workers';
import { stableHash, type RuntimeContext } from '@nsym/sdk';
import { MAX_BACKOFF_DOUBLINGS, REQUEUE_MARKER, RETRIES_EXHAUSTED } from './constants.js';
import { codeOf, isFenceStale, isLeaseLost, isNonRetryable, messageOf, retryAfterMsOf, wakeKey } from './helpers.js';
import type { WorkerPoolRuntime } from './types.js';

export const roleServed = (rt: WorkerPoolRuntime, task: TaskRecord): boolean =>
  task.workerRole === undefined ? rt.serveDefault : rt.allowedRoles.includes(task.workerRole);

export const tasks = (rt: WorkerPoolRuntime): TasksPort => rt.handles.requirePort<TasksPort>(TASKS_PORT);
export const redact = (rt: WorkerPoolRuntime, ctx: RuntimeContext | undefined, text: string): string => {
  const { handles } = rt;
  if (!ctx) return text;
  const secrets = handles.getPort<SecretsPort>(SECRETS_PORT);
  return secrets ? secrets.redactText(ctx, text) : text;
};

export const contextFor = (rt: WorkerPoolRuntime, tenantId: string, origin: TaskOrigin): RuntimeContext =>
  rt.issueContext({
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
export const contextForTask = (rt: WorkerPoolRuntime, tenantId: string, origin: TaskOrigin, task: TaskRecord, lookup: RuntimeContext): RuntimeContext => {
  if (task.actorId === origin.actorId) return lookup;
  const { actorId: _queuedBy, ...rest } = origin;
  return contextFor(rt, tenantId, { ...rest, ...(task.actorId !== undefined ? { actorId: task.actorId } : {}) });
};

/**
 * How long a task that is `queued` again waits before its next lease. A task woken while its job
 * was leased (no `haltCode`) runs at once; one requeued on a transient refusal backs off
 * exponentially with its `requeues` count, up to `maxRetryAfterMs`, with jitter so runs contending
 * for one scope spread out.
 */
export const requeueDelay = (rt: WorkerPoolRuntime, task: TaskRecord): number => {
  const { retryAfterMs, maxRetryAfterMs } = rt;
  if (task.haltCode === undefined) return 0;
  const n = Math.max(1, task.requeues ?? 1);
  const base = Math.min(maxRetryAfterMs, retryAfterMs * 2 ** Math.min(n - 1, MAX_BACKOFF_DOUBLINGS));
  // Jitter from the task and its requeue count, not a random source: kits stay deterministic
  // (replays and tests reproduce it), and different tasks still spread across the window.
  const jitter = parseInt(stableHash([task.id, n]).slice(0, 8), 16) / 0xffffffff;
  return Math.round(base / 2 + jitter * (base / 2));
};

/** A task nothing more is owed to: finished, gone, parked on a signal, or waiting on reconciliation. */
export const settled = (task: TaskRecord | undefined): boolean =>
  task !== undefined &&
  (isTerminalTaskStatus(task.status) || task.status === 'waiting' || task.status === 'reconciling');

/**
 * Answers the job once its run ended (or there was nothing to run). A task that is `queued` again
 * keeps this job: it is given back (`fail` with the requeue marker) to be leased after the
 * backoff, never completed and enqueued anew, so there is no moment with the task queued and no
 * job behind it. A job with no attempts left dies instead, and `failAbandoned` gives the task a
 * fresh one. The job is answered under `sweep`; a fresh job is enqueued under `ctx`, the job tenant's.
 */
export const finish = async (rt: WorkerPoolRuntime, sweep: RuntimeContext, held: JobLease<TaskJobPayload>, ctx: RuntimeContext): Promise<void> => {
  const { maxAttempts, queue } = rt;
  const { taskId } = held.job.payload;
  const after = await tasks(rt).getTask(ctx, taskId);
  if (after?.status === 'queued') {
    // review #47: a requeue is not a failed attempt; giving the job back keeps its attempts.
    await queue.fail(sweep, held, {
      error: `${REQUEUE_MARKER}${after.haltCode ?? 'woken while its job was leased'}`,
      retryAfterMs: requeueDelay(rt, after),
      requeue: true,
    });
    return;
  }
  await queue.complete(sweep, held);
  // review #44: a wake that landed after the read above was deduplicated against this job,
  // which is now complete. Read again: a task queued now has no job behind it, so it gets one
  // (a wake after the completion already has its own job, and this enqueue folds into it).
  const now = await tasks(rt).getTask(ctx, taskId);
  if (now?.status === 'queued') {
    const tenantId = held.job.tenantId;
    await queue.enqueue(ctx, {
      tenantId,
      queue: held.job.queue,
      key: taskId,
      payload: { taskId, origin: takeOrigin(rt, tenantId, taskId, held.job.payload.origin) },
      ...(now.haltCode !== undefined ? { delayMs: requeueDelay(rt, now) } : {}),
      maxAttempts,
    });
  }
};

/** Marks a task failed after its job used every attempt (or hit a non-retryable refusal); already finished or gone is fine. */
export const giveUp = async (
  rt: WorkerPoolRuntime,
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
    await tasks(rt).transitionTask(failCtx, taskId, 'failed', {
      haltCode,
      haltReason: redact(rt, failCtx, error),
    });
  } catch {
    // Already finished some other way: leave it as it is.
  }
};

/** The origin a task's next run continues: the latest wake folded into its open job, else the job's own. */
export const takeOrigin = (rt: WorkerPoolRuntime, tenantId: string, taskId: string, fallback: TaskOrigin): TaskOrigin => {
  const { latestWakeOrigin } = rt;
  const key = wakeKey(tenantId, taskId);
  const origin = latestWakeOrigin.get(key) ?? fallback;
  latestWakeOrigin.delete(key);
  return origin;
};

/** Runs one leased task; never throws (every way it can end is an outcome). The job is answered under `sweep`. */
export const runJob = async (rt: WorkerPoolRuntime, sweep: RuntimeContext, lease: JobLease<TaskJobPayload>): Promise<WorkOutcome> => {
  const { leaseMs, maxAttempts, retryAfterMs, maxRetryAfterMs, queue } = rt;
  const { taskId } = lease.job.payload;
  const origin = takeOrigin(rt, lease.job.tenantId, taskId, lease.job.payload.origin);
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
    const lookup = contextFor(rt, lease.job.tenantId, origin);
    ctx = lookup;
    const task = await tasks(rt).getTask(lookup, taskId);
    // Finished, gone, or waiting (a signal queues it again): nothing to run now.
    if (!task || settled(task)) {
      await stopHeartbeat();
      await finish(rt, sweep, held, lookup);
      return { ...base, outcome: 'skipped' };
    }
    const rightQueue = taskQueueForRole(task.workerRole);
    if (!roleServed(rt, task) || lease.job.queue !== rightQueue) {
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
    ctx = contextForTask(rt, lease.job.tenantId, origin, task, lookup);
    let final: TaskRecord;
    try {
      // `queued` starts the run; `running` resumes it from its checkpoint (a worker stopped mid-run).
      final = await tasks(rt).runTask(ctx, taskId);
    } catch (err) {
      if (isLeaseLost(err)) throw err;
      await stopHeartbeat();
      const error = redact(rt, ctx, messageOf(err));
      // Always answer the queue lease BEFORE transitioning the task: if another worker already
      // took over this lease, the answer throws `LEASE_LOST` and we never fence-kill the live run.
      if (isFenceStale(err)) {
        // Another executor (`nsym run --resume`, or a worker that took the job over) holds the
        // run's fence: the run is theirs. The job is settled, not failed: failing it would lease
        // it again and take the fence back, or, on its last attempt, leave a dead job that
        // `failAbandoned` would fail the task for, killing the live run.
        await finish(rt, sweep, held, ctx);
        return { ...base, outcome: 'skipped', error };
      }
      if (isNonRetryable(err)) {
        // A provider decision (e.g. 4xx client error or content filter) will not succeed on
        // retry: settle the lease immediately and fail the task so metered budgets are not burned.
        await queue.complete(sweep, held);
        const latest = await tasks(rt).getTask(ctx, taskId).catch(() => undefined);
        if (settled(latest)) return { ...base, outcome: 'skipped', error };
        await giveUp(rt, ctx, taskId, error, latest?.activeRunId ?? activeRunId, codeOf(err) ?? 'NON_RETRYABLE_ERROR');
        return { ...base, outcome: 'gave_up', error };
      }
      if (lastAttempt) {
        await queue.fail(sweep, held, { error });
        const latest = await tasks(rt).getTask(ctx, taskId).catch(() => undefined);
        if (settled(latest)) return { ...base, outcome: 'skipped', error };
        await giveUp(rt, ctx, taskId, error, latest?.activeRunId ?? activeRunId);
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
    await finish(rt, sweep, held, ctx);
    return { ...base, outcome: final.status };
  } catch (err) {
    await stopHeartbeat();
    if (isLeaseLost(err)) return { ...base, outcome: 'lease_lost' };
    // The worker's own step failed (store or queue): give the job back for another try, or, on
    // its last attempt, fail the task too, so it is not left `running` with no job behind it.
    // A task that is waiting, finished, or queued again is not failed: its run ended well.
    const error = redact(rt, ctx, messageOf(err));
    const latest = ctx ? await tasks(rt).getTask(ctx, taskId).catch(() => undefined) : undefined;
    const queuedAgain = latest?.status === 'queued';
    try {
      await queue.fail(
        sweep,
        held,
        queuedAgain
          ? { error: `${REQUEUE_MARKER}${error}`, retryAfterMs: requeueDelay(rt, latest) }
          : { error, retryAfterMs }
      );
    } catch (failErr) {
      if (isLeaseLost(failErr)) return { ...base, outcome: 'lease_lost' };
    }
    if (settled(latest)) return { ...base, outcome: 'skipped', error };
    if (lastAttempt && ctx && !queuedAgain) {
      await giveUp(rt, ctx, taskId, error, latest?.activeRunId ?? activeRunId);
      return { ...base, outcome: 'gave_up', error };
    }
    return { ...base, outcome: 'retry', error };
  } finally {
    clearInterval(heartbeat);
  }
};
