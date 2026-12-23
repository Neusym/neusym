import {
  CODE_TASK_NOT_FOUND,
  EVENT_TASK_CHANGED,
  TERMINAL_TASK_STATUSES,
  type RefusedAnswer,
  type RunCheckpoint,
  type RunRecord,
  type TaskChangedPayload,
  type TaskRecord,
  type TaskStatus,
} from '@neusym/contract-tasks';
import {
  MAX_EVENT_CHAIN_ANCHOR_BUDGET,
  narrowestCapture,
  type FenceCheck,
  type RuntimeContext,
  type WriteOp,
} from '@neusym/sdk';
import { ALLOWED_TRANSITIONS, PENDING_STATUSES, SIGNAL_WAITS, TASK_STATUS_CHANGED, TASKS_KIT } from './constants.js';
import { isCasConflict, isUnconsumed, keyOf, runFenceScope, signalWaitId } from './helpers.js';
import type { SignalWait, TaskPatch, TasksRuntime } from './types.js';

export const claimFence = (runtime: TasksRuntime, ctx: RuntimeContext, runId: string): FenceCheck | undefined => {
  const { claims } = runtime;
  const epoch = claims.get(keyOf(ctx.tenantId, runId));
  return epoch === undefined ? undefined : { scope: runFenceScope(runId), epoch };
};

/** The place in its event chain a task keeps when it first waits (see `wakeTask`). None without `handles.eventChains`. */
const placeInChain = async (runtime: TasksRuntime, ctx: RuntimeContext): Promise<TaskRecord['chain']> => {
  const anchorId = await runtime.handles.eventChains?.anchor(ctx, { budget: MAX_EVENT_CHAIN_ANCHOR_BUDGET });
  return anchorId === undefined ? undefined : { anchorId, depth: ctx.eventDepth ?? 0 };
};

/**
 * The only code path that changes a task's status. A terminal status closes the active run in the
 * same commit (with `finalCheckpoint`, if given). Writes on a run this instance executes carry its
 * claim's fence; closing a run someone else may be executing takes the fence first, which cuts
 * that executor off.
 */
export const applyTransition = async (
  runtime: TasksRuntime,
  ctx: RuntimeContext,
  taskId: string,
  status: TaskStatus,
  patch: TaskPatch,
  finalCheckpoint?: RunCheckpoint,
  onlyFrom?: readonly TaskStatus[]
): Promise<TaskRecord> => {
  const { handles } = runtime;
  const store = handles.storeFor(ctx);
  const existing = await store.get<TaskRecord>('tasks', taskId);
  if (!existing) throw Object.assign(new Error(`Task "${taskId}" not found.`), { code: CODE_TASK_NOT_FOUND });
  // A caller that decided on an earlier read (a halt of pending work, a wake of a waiting task)
  // names the statuses it decided on: a task that moved on since is left alone.
  if (onlyFrom && !onlyFrom.includes(existing.data.status)) {
    throw Object.assign(
      new Error(`Task "${taskId}" is "${existing.data.status}" now, no longer ${onlyFrom.map((st) => `"${st}"`).join(' or ')}.`),
      { code: TASK_STATUS_CHANGED }
    );
  }
  if (!ALLOWED_TRANSITIONS[existing.data.status]?.includes(status)) {
    throw new Error(
      `Illegal task transition "${existing.data.status}" -> "${status}" for task "${taskId}".`
    );
  }

  // Parking on a signal: if it already resolved and no task has used that resolution yet, the
  // task goes straight back to `queued` with it and uses it up; otherwise it waits for the next
  // one. Either way the wait document is written too, so a resolution racing the park conflicts.
  let target = status;
  let effectivePatch = patch;
  let waitWrite: WriteOp | undefined;
  if (status === 'waiting' && patch.waitingFor) {
    const { kind, ref } = patch.waitingFor;
    const id = signalWaitId(kind, ref);
    const waitDoc = await store.get<SignalWait>(SIGNAL_WAITS, id);
    const resolved = waitDoc?.data.resolved;
    const usable =
      resolved !== undefined &&
      isUnconsumed(resolved) &&
      (resolved.taskId === undefined || resolved.taskId === taskId) &&
      (resolved.id === undefined || existing.data.signal?.resolutionId !== resolved.id);
    if (usable) {
      target = 'queued';
      effectivePatch = {
        ...patch,
        waitingFor: undefined,
        signal: {
          kind,
          ref,
          ...(resolved.outcome !== undefined ? { outcome: resolved.outcome } : {}),
          ...(resolved.resolvedBy !== undefined ? { resolvedBy: resolved.resolvedBy } : {}),
          ...(resolved.id !== undefined ? { resolutionId: resolved.id } : {}),
        },
      };
    }
    const nextWait: SignalWait = {
      ...(waitDoc?.data ?? {}),
      kind,
      ref,
      ...(usable ? { resolved: { ...resolved, consumedBy: [taskId] } } : {}),
    };
    waitWrite = {
      kind: 'put',
      collection: SIGNAL_WAITS,
      id,
      data: nextWait as unknown as Record<string, unknown>,
      expectedVersion: waitDoc?.version ?? 0,
    };
  }

  // Parked: the task keeps its place in its event chain, which its wakes continue from. Taken before
  // the commit: a refused commit leaves an unused anchor, nothing else.
  if ((target === 'waiting' || target === 'reconciling') && existing.data.chain === undefined) {
    const chain = await placeInChain(runtime, ctx);
    if (chain !== undefined) effectivePatch = { ...effectivePatch, chain };
  }

  const updated: TaskRecord = {
    ...existing.data,
    ...effectivePatch,
    status: target,
    updatedAt: ctx.nowIso(),
  };
  // The requeue count describes only a task put back in the queue by its executor.
  if (target !== 'queued' || effectivePatch.requeues === undefined) delete updated.requeues;
  // So does the time it waits for: a task queued again without one runs as soon as a worker is free.
  if (target !== 'queued' || effectivePatch.notBefore === undefined) delete updated.notBefore;
  // Clear stale haltCode/haltReason when resuming, completing, or waking back to queued without a new haltCode.
  if (
    target === 'completed' ||
    target === 'running' ||
    (target === 'queued' && effectivePatch.haltCode === undefined)
  ) {
    delete updated.haltCode;
    delete updated.haltReason;
  }
  if (target === 'running' || target === 'completed') {
    delete updated.waitingFor;
  }
  if (target === 'completed') delete updated.refusedAnswer;

  const writes: WriteOp[] = [
    {
      kind: 'put',
      collection: 'tasks',
      id: taskId,
      data: updated as unknown as Record<string, unknown>,
      expectedVersion: existing.version,
    },
    ...(waitWrite ? [waitWrite] : []),
  ];

  let fence = updated.activeRunId ? claimFence(runtime, ctx, updated.activeRunId) : undefined;
  if (updated.activeRunId && TERMINAL_TASK_STATUSES.has(status)) {
    const runDoc = await store.get<RunRecord>('runs', updated.activeRunId);
    if (runDoc && runDoc.data.status === 'running') {
      if (!fence) {
        const scope = runFenceScope(runDoc.id);
        fence = { scope, epoch: await store.acquireFence(scope) };
      }
      const runStatus =
        status === 'completed' ? 'completed' : status === 'failed' ? 'failed' : 'halted';
      const closedRun: RunRecord = {
        ...runDoc.data,
        status: runStatus,
        checkpoint: finalCheckpoint
          ? {
              ...structuredClone(finalCheckpoint),
              // Taint never clears, and observations come strictly from persisted checkpoints.
              tainted: runDoc.data.checkpoint.tainted || finalCheckpoint.tainted,
              observations: structuredClone(runDoc.data.checkpoint.observations ?? []),
            }
          : runDoc.data.checkpoint,
        updatedAt: ctx.nowIso(),
      };
      writes.push({
        kind: 'put',
        collection: 'runs',
        id: runDoc.id,
        data: closedRun as unknown as Record<string, unknown>,
        expectedVersion: runDoc.version,
      });
    }
  }

  const payload: TaskChangedPayload = {
    taskId,
    status: target,
    ...(updated.activeRunId !== undefined ? { runId: updated.activeRunId } : {}),
    haltCode: updated.haltCode,
    ...(updated.goalId !== undefined ? { goalId: updated.goalId } : {}),
    ...(updated.scopeId !== undefined ? { scopeId: updated.scopeId } : {}),
    ...(updated.workerRole !== undefined ? { workerRole: updated.workerRole } : {}),
    ...(updated.evalTrial !== undefined ? { evalRunId: updated.evalTrial.evalRunId } : {}),
  };
  await store.commit({
    writes,
    events: [
      {
        type: EVENT_TASK_CHANGED,
        source: TASKS_KIT.id,
        traceId: ctx.traceId,
        payload,
      },
    ],
    ...(fence ? { fence } : {}),
  });

  return updated;
};

/**
 * Keeps on the task the answer a `task.complete` guard refused, so a run that ends there still tells
 * people what the agent said. The caller has already passed it through the `output.release` guards.
 */
export const keepRefusedAnswer = async (
  runtime: TasksRuntime,
  ctx: RuntimeContext,
  taskId: string,
  refusedAnswer: RefusedAnswer
): Promise<TaskRecord> => {
  const store = runtime.handles.storeFor(ctx);
  const existing = await store.get<TaskRecord>('tasks', taskId);
  if (!existing) throw Object.assign(new Error(`Task "${taskId}" not found.`), { code: CODE_TASK_NOT_FOUND });
  // Halted by something else while the guards ran: a finished task's record no longer changes.
  if (TERMINAL_TASK_STATUSES.has(existing.data.status)) return existing.data;
  const updated: TaskRecord = { ...existing.data, refusedAnswer, updatedAt: ctx.nowIso() };
  const fence = updated.activeRunId ? claimFence(runtime, ctx, updated.activeRunId) : undefined;
  await store.commit({
    writes: [
      {
        kind: 'put',
        collection: 'tasks',
        id: taskId,
        data: updated as unknown as Record<string, unknown>,
        expectedVersion: existing.version,
      },
    ],
    ...(fence ? { fence } : {}),
  });
  return updated;
};

/** Halts every queued or waiting task of the context's tenant that `inScope` picks. */
export const haltPending = async (
  runtime: TasksRuntime,
  ctx: RuntimeContext,
  haltCode: string,
  haltReason: string,
  inScope: (task: TaskRecord) => boolean
): Promise<void> => {
  const { handles } = runtime;
  const store = handles.storeFor(ctx);
  for (const status of PENDING_STATUSES) {
    for (const doc of await store.query<TaskRecord>('tasks', { index: 'by_status', values: [status] })) {
      if (!inScope(doc.data)) continue;
      // Re-check before transitioning so a task that started running or completed concurrently
      // is neither unexpectedly halted nor allowed to crash this consumer with an illegal transition.
      const current = await store.get<TaskRecord>('tasks', doc.id);
      if (!current || !PENDING_STATUSES.includes(current.data.status) || !inScope(current.data)) continue;
      // The halt is the halted task's own change: its event names that task and its run, session
      // and capture, not those of the work whose event caused the halt.
      const { runId: _cause, sessionId: _causeSession, ...cause } = ctx;
      const haltCtx: RuntimeContext = {
        ...cause,
        taskId: doc.id,
        ...(current.data.activeRunId !== undefined ? { runId: current.data.activeRunId } : {}),
        ...(current.data.sessionId !== undefined ? { sessionId: current.data.sessionId } : {}),
        ...(current.data.mode !== undefined && current.data.mode !== 'live' ? { mode: current.data.mode } : {}),
        capture: narrowestCapture(ctx.capture, current.data.capture),
      };
      try {
        // Only from a pending status: a task that started running since is left to its own checks.
        await applyTransition(runtime, haltCtx, doc.id, 'halted', { haltCode, haltReason }, undefined, PENDING_STATUSES);
      } catch (err) {
        // If another worker started or closed the task between our read and commit, leave it alone.
        if (isCasConflict(err) || (err as { code?: unknown }).code === TASK_STATUS_CHANGED) continue;
        const after = await store.get<TaskRecord>('tasks', doc.id);
        if (!after || !PENDING_STATUSES.includes(after.data.status)) continue;
        throw err;
      }
    }
  }
};
