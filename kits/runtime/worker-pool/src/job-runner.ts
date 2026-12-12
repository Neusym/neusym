import type { JobLease } from '@neusym/contract-queue';
import { REDACTOR_PORT, type RedactorPort } from '@neusym/contract-redactor';
import { isTerminalTaskStatus, TASKS_PORT, type TaskRecord, type TasksPort } from '@neusym/contract-tasks';
import {
  CODE_WORKER_ROLE_MISMATCH,
  taskQueueForRole,
  type TaskJobPayload,
  type TaskOrigin,
  type WorkOutcome,
} from '@neusym/contract-workers';
import { stableFraction, type RuntimeContext } from '@neusym/sdk';
import {
  MAX_BACKOFF_DOUBLINGS,
  REQUEUE_MARKER,
  RETRIES_EXHAUSTED,
  WORKER_WAKE_ORIGINS_COLLECTION,
} from './constants.js';
import {
  codeOf,
  isCasConflict,
  isFenceStale,
  isLeaseLost,
  isNonRetryable,
  messageOf,
  resolveTaskPriority,
  retryAfterMsOf,
  wakeDocId,
} from './helpers.js';
import type { StoredWakeOrigin, WorkerPoolRuntime } from './types.js';

export const roleServed = (rt: WorkerPoolRuntime, task: TaskRecord): boolean =>
  task.workerRole === undefined ? rt.serveDefault : rt.allowedRoles.includes(task.workerRole);

export const tasks = (rt: WorkerPoolRuntime): TasksPort => rt.handles.requirePort<TasksPort>(TASKS_PORT);
export const redact = (rt: WorkerPoolRuntime, ctx: RuntimeContext | undefined, text: string): string => {
  const { handles } = rt;
  if (!ctx) return text;
  const secrets = handles.getPort<RedactorPort>(REDACTOR_PORT);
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

export const contextForTask = (rt: WorkerPoolRuntime, tenantId: string, origin: TaskOrigin, task: TaskRecord, lookup: RuntimeContext): RuntimeContext => {
  if (task.actorId === origin.actorId) return lookup;
  const { actorId: _queuedBy, ...rest } = origin;
  return contextFor(rt, tenantId, { ...rest, ...(task.actorId !== undefined ? { actorId: task.actorId } : {}) });
};

/**
 * How long a task its executor put back in the queue waits: a backoff that grows with its requeue
 * count up to `maxRetryAfterMs`, and never less than the time left until its `notBefore` (a limit
 * that resets in hours is waited out, not retried every few minutes).
 */
export const requeueDelay = (rt: WorkerPoolRuntime, task: TaskRecord, nowMs: number): number => {
  const { retryAfterMs, maxRetryAfterMs } = rt;
  if (task.haltCode === undefined) return notBeforeDelay(task, nowMs);
  const n = Math.max(1, task.requeues ?? 1);
  const base = Math.min(maxRetryAfterMs, retryAfterMs * 2 ** Math.min(n - 1, MAX_BACKOFF_DOUBLINGS));
  const jitter = stableFraction([task.id, n]);
  return Math.max(Math.round(base / 2 + jitter * (base / 2)), notBeforeDelay(task, nowMs));
};

/** Milliseconds from `nowMs` until the task's `notBefore`; 0 when it has none or it has passed. */
export const notBeforeDelay = (task: TaskRecord, nowMs: number): number => {
  if (task.notBefore === undefined) return 0;
  const at = Date.parse(task.notBefore);
  return Number.isFinite(at) ? Math.max(0, at - nowMs) : 0;
};

export const settled = (task: TaskRecord | undefined): boolean =>
  task !== undefined &&
  (isTerminalTaskStatus(task.status) || task.status === 'waiting' || task.status === 'reconciling');

/** Persists the latest wake origin in durable store so multi-process workers never lose wake trace/session. */
export const saveWakeOrigin = async (
  rt: WorkerPoolRuntime,
  ctx: RuntimeContext,
  taskId: string,
  origin: TaskOrigin
): Promise<void> => {
  const store = rt.handles.storeFor(ctx);
  const id = wakeDocId(taskId);
  for (let attempt = 0; attempt < 5; attempt++) {
    const existing = await store.get<StoredWakeOrigin>(WORKER_WAKE_ORIGINS_COLLECTION, id);
    const next: StoredWakeOrigin = {
      id,
      taskId,
      origin,
      updatedAt: ctx.nowIso(),
    };
    try {
      await store.commit({
        writes: [
          {
            kind: 'put',
            collection: WORKER_WAKE_ORIGINS_COLLECTION,
            id,
            data: next as unknown as Record<string, unknown>,
            expectedVersion: existing?.version ?? 0,
          },
        ],
      });
      return;
    } catch (err) {
      if (!isCasConflict(err) || attempt === 4) throw err;
    }
  }
};

/** Atomically reads and consumes any persisted wake origin for `taskId`, falling back to `fallback`. */
export const takeOrigin = async (
  rt: WorkerPoolRuntime,
  ctx: RuntimeContext,
  taskId: string,
  fallback: TaskOrigin
): Promise<TaskOrigin> => {
  const store = rt.handles.storeFor(ctx);
  const id = wakeDocId(taskId);
  for (let attempt = 0; attempt < 5; attempt++) {
    const existing = await store.get<StoredWakeOrigin>(WORKER_WAKE_ORIGINS_COLLECTION, id);
    if (!existing) return fallback;
    try {
      await store.commit({
        writes: [
          {
            kind: 'delete',
            collection: WORKER_WAKE_ORIGINS_COLLECTION,
            id,
            expectedVersion: existing.version,
          },
        ],
      });
      return existing.data.origin;
    } catch (err) {
      if (!isCasConflict(err)) return existing.data.origin;
    }
  }
  return fallback;
};

export const finish = async (rt: WorkerPoolRuntime, sweep: RuntimeContext, held: JobLease<TaskJobPayload>, ctx: RuntimeContext): Promise<void> => {
  const { maxAttempts, queue } = rt;
  const { taskId } = held.job.payload;
  const after = await tasks(rt).getTask(ctx, taskId);
  if (after?.status === 'queued') {
    await queue.fail(sweep, held, {
      error: `${REQUEUE_MARKER}${after.haltCode ?? 'woken while its job was leased'}`,
      retryAfterMs: requeueDelay(rt, after, ctx.nowMs()),
      requeue: true,
    });
    return;
  }
  await queue.complete(sweep, held);
  const now = await tasks(rt).getTask(ctx, taskId);
  if (now?.status === 'queued') {
    const tenantId = held.job.tenantId;
    const origin = await takeOrigin(rt, ctx, taskId, held.job.payload.origin);
    await queue.enqueue(ctx, {
      tenantId,
      queue: held.job.queue,
      key: taskId,
      payload: { taskId, origin },
      priority: resolveTaskPriority(rt, now),
      ...(now.haltCode !== undefined || now.notBefore !== undefined ? { delayMs: requeueDelay(rt, now, ctx.nowMs()) } : {}),
      maxAttempts,
    });
  }
};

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

/** Runs one leased task; never throws (every way it can end is an outcome). The job is answered under `sweep`. */
export const runJob = async (rt: WorkerPoolRuntime, sweep: RuntimeContext, lease: JobLease<TaskJobPayload>): Promise<WorkOutcome> => {
  const { leaseMs, maxAttempts, retryAfterMs, maxRetryAfterMs, queue } = rt;
  const { taskId } = lease.job.payload;
  const base = { tenantId: lease.job.tenantId, taskId, jobId: lease.job.id, attempt: lease.job.attempts };
  const lastAttempt = lease.job.attempts >= lease.job.maxAttempts;
  let held = lease;
  let ctx: RuntimeContext | undefined;
  let activeRunId: string | undefined;
  let heartbeatStopped = false;
  let heartbeatInFlight: Promise<void> | undefined;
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

  const stopHeartbeat = async (): Promise<void> => {
    if (heartbeatStopped) return;
    heartbeatStopped = true;
    clearInterval(heartbeat);
    await heartbeatInFlight;
  };

  try {
    const bootstrapCtx = contextFor(rt, lease.job.tenantId, lease.job.payload.origin);
    const origin = await takeOrigin(rt, bootstrapCtx, taskId, lease.job.payload.origin);
    const lookup = contextFor(rt, lease.job.tenantId, origin);
    ctx = lookup;
    const task = await tasks(rt).getTask(lookup, taskId);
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
        priority: resolveTaskPriority(rt, task),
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
      final = await tasks(rt).runTask(ctx, taskId);
    } catch (err) {
      if (isLeaseLost(err)) throw err;
      await stopHeartbeat();
      const error = redact(rt, ctx, messageOf(err));
      if (isFenceStale(err)) {
        await finish(rt, sweep, held, ctx);
        return { ...base, outcome: 'skipped', error };
      }
      if (isNonRetryable(err)) {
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
    await stopHeartbeat();
    await finish(rt, sweep, held, ctx);
    return { ...base, outcome: final.status };
  } catch (err) {
    await stopHeartbeat();
    if (isLeaseLost(err)) return { ...base, outcome: 'lease_lost' };
    const error = redact(rt, ctx, messageOf(err));
    const latest = ctx ? await tasks(rt).getTask(ctx, taskId).catch(() => undefined) : undefined;
    const queuedAgain = latest?.status === 'queued';
    try {
      await queue.fail(
        sweep,
        held,
        queuedAgain
          ? { error: `${REQUEUE_MARKER}${error}`, retryAfterMs: requeueDelay(rt, latest, sweep.nowMs()) }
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
