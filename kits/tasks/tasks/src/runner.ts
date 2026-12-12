import { EXECUTOR_PORT, type ExecutorPort } from '@neusym/contract-executor';
import {
  CODE_EVAL_TRIAL_LEVEL_DENIED,
  CODE_TASK_NOT_FOUND,
  EVENT_TASK_CHANGED,
  TERMINAL_TASK_STATUSES,
  type RunRecord,
  type TaskChangedPayload,
  type TaskExecutorFn,
  type TaskRecord,
} from '@neusym/contract-tasks';
import { compareWorkspaceLevel, narrowestCapture, type FenceCheck, type RuntimeContext, type WriteOp } from '@neusym/sdk';
import { TASK_ACTOR_MISMATCH, TASK_RUN_SPAN, TASKS_KIT } from './constants.js';
import { keyOf, runFenceScope } from './helpers.js';
import { applyTransition } from './transitions.js';
import type { TasksRuntime } from './types.js';

export const resolveExecutor = (runtime: TasksRuntime): TaskExecutorFn | undefined => {
  const { handles } = runtime;
  const port = handles.getPort<ExecutorPort>(EXECUTOR_PORT);
  if (port) return (ctx, task, run) => port.executeTask(ctx, task, run);
  return runtime.registeredExecutor;
};

/** Claims the task's run for this execution (creating it if needed) and runs the executor. */
export const executeRun = async (runtime: TasksRuntime, ctx: RuntimeContext, taskId: string): Promise<TaskRecord> => {
  const { handles } = runtime;
  const executor = resolveExecutor(runtime);
  if (!executor) {
    throw new Error(
      `No task executor: load a kit providing ${EXECUTOR_PORT} (such as harness) or call registerExecutor.`
    );
  }
  const store = handles.storeFor(ctx);
  const taskDoc = await store.get<TaskRecord>('tasks', taskId);
  if (!taskDoc) throw Object.assign(new Error(`Task "${taskId}" not found.`), { code: CODE_TASK_NOT_FOUND });
  const task = taskDoc.data;

  // Finished, parked on a signal, or reconciling: only its signal wakes a waiting task, and a
  // reconciling task waits for reconciliation rather than being re-entered by runTask.
  if (TERMINAL_TASK_STATUSES.has(task.status) || task.status === 'waiting' || task.status === 'reconciling') {
    return task;
  }
  // Guards decide on `ctx.actorId`: a run acts for the actor the task was created for, whoever
  // resumes it, so a task woken by another actor's signal never runs with the resolver's rights.
  if (task.actorId !== ctx.actorId) {
    throw Object.assign(
      new Error(
        `Task "${taskId}" was created for actor "${task.actorId ?? '(none)'}" and cannot run for actor "${ctx.actorId ?? '(none)'}".`
      ),
      { code: TASK_ACTOR_MISMATCH }
    );
  }

  // Live sandbox evaluation trials may only execute in workspaces at or below level `draft`.
  if (task.evalTrial !== undefined && compareWorkspaceLevel(handles.deployment.level, 'draft') > 0) {
    return applyTransition(runtime, ctx, taskId, 'failed', {
      haltCode: CODE_EVAL_TRIAL_LEVEL_DENIED,
      haltReason: `Evaluation trial task "${taskId}" cannot run in a "${handles.deployment.level}" workspace (maximum allowed level is "draft").`,
    });
  }

  // Resume existing in-flight run from its persisted checkpoint if present (v5-29)
  let existingRun: { data: RunRecord; version: number } | undefined;
  if (task.activeRunId) {
    const doc = await store.get<RunRecord>('runs', task.activeRunId);
    if (doc && doc.data.status === 'running') existingRun = doc;
  }

  // Everything from here runs in the run's root span, so the claim, every step and the final
  // transition share one trace tree and every event they commit names this run and task.
  const runId = existingRun?.data.id ?? ctx.nextId('run');
  // The run continues the task's session (none, if it was created without one) and captures no
  // more than the task was created with, whoever resumes it (a copy may lower capture, never raise it).
  const { sessionId: _resumerSession, ...resumer } = ctx;
  const runCtx: RuntimeContext = {
    ...resumer,
    taskId: task.id,
    runId,
    ...(task.sessionId !== undefined ? { sessionId: task.sessionId } : {}),
    capture: narrowestCapture(ctx.capture, task.capture),
    // A non-live task (a replay) runs in its own mode for whoever resumes it; the kernel lets live
    // work narrow to it and refuses a non-live caller switching to another mode.
    ...(task.mode !== undefined && task.mode !== 'live' ? { mode: task.mode } : {}),
  };
  return handles.withSpan(
    runCtx,
    TASK_RUN_SPAN,
    async (span) => {
      const final = await claimAndExecute(runtime, span.ctx, executor, taskDoc.version, task, runId, existingRun);
      span.setAttributes({
        status: final.status,
        ...(final.haltCode !== undefined ? { haltCode: final.haltCode } : {}),
      });
      if (final.status !== 'completed' && TERMINAL_TASK_STATUSES.has(final.status)) {
        span.setError(final.haltCode ?? final.status);
      }
      return final;
    },
    { resumed: existingRun !== undefined }
  );
};

/** Takes the run's fence (creating the run if needed) and hands the run to the executor. */
export const claimAndExecute = async (
  runtime: TasksRuntime,
  ctx: RuntimeContext,
  executor: TaskExecutorFn,
  taskVersion: number,
  claimedTask: TaskRecord,
  runId: string,
  existingRun: { data: RunRecord; version: number } | undefined
): Promise<TaskRecord> => {
  const { handles, claims } = runtime;
  const store = handles.storeFor(ctx);
  let task = claimedTask;
  // Taking the run's fence invalidates every earlier claim, including one held by a process that
  // is still running it: from here on only this execution can write the run.
  const scope = runFenceScope(runId);
  const epoch = await store.acquireFence(scope);
  const fence: FenceCheck = { scope, epoch };
  const nowIso = ctx.nowIso();
  let run: RunRecord;

  if (existingRun) {
    run = { ...existingRun.data, claimEpoch: epoch, updatedAt: nowIso };
    const writes: WriteOp[] = [
      {
        kind: 'put',
        collection: 'runs',
        id: runId,
        data: run as unknown as Record<string, unknown>,
        expectedVersion: existingRun.version,
      },
    ];
    // A task woken from a wait (or requeued on contention) comes back `queued` with its run still
    // open: resuming that run makes it `running` again and clears any transient requeue reason.
    const resumedFrom = task.status;
    if (resumedFrom !== 'running') {
      const { haltCode: _hc, haltReason: _hr, requeues: _rq, notBefore: _nb, ...restTask } = task;
      task = { ...restTask, status: 'running', updatedAt: nowIso };
      writes.push({
        kind: 'put',
        collection: 'tasks',
        id: task.id,
        data: task as unknown as Record<string, unknown>,
        expectedVersion: taskVersion,
      });
    }
    await store.commit({
      writes,
      ...(resumedFrom !== 'running'
        ? {
            events: [
              {
                type: EVENT_TASK_CHANGED,
                source: TASKS_KIT.id,
                traceId: ctx.traceId,
                payload: {
                  taskId: task.id,
                  runId,
                  status: 'running',
                  ...(task.goalId !== undefined ? { goalId: task.goalId } : {}),
                  ...(task.scopeId !== undefined ? { scopeId: task.scopeId } : {}),
                  ...(task.workerRole !== undefined ? { workerRole: task.workerRole } : {}),
                  ...(task.evalTrial !== undefined ? { evalRunId: task.evalTrial.evalRunId } : {}),
                } satisfies TaskChangedPayload,
              },
            ],
          }
        : {}),
      fence,
    });
  } else {
    run = {
      id: runId,
      taskId: task.id,
      tenantId: ctx.tenantId,
      status: 'running',
      // The executor fills in its own state; tasks@1 keeps only the envelope.
      checkpoint: { step: 0, tainted: false, observations: [] },
      claimEpoch: epoch,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    task = {
      ...task,
      status: 'running',
      activeRunId: runId,
      updatedAt: nowIso,
    };
    const payload: TaskChangedPayload = {
      taskId: task.id,
      runId,
      status: 'running',
      ...(task.goalId !== undefined ? { goalId: task.goalId } : {}),
      ...(task.scopeId !== undefined ? { scopeId: task.scopeId } : {}),
      ...(task.workerRole !== undefined ? { workerRole: task.workerRole } : {}),
      ...(task.evalTrial !== undefined ? { evalRunId: task.evalTrial.evalRunId } : {}),
    };
    await store.commit({
      writes: [
        {
          kind: 'put',
          collection: 'runs',
          id: runId,
          data: run as unknown as Record<string, unknown>,
          expectedVersion: 0,
        },
        {
          kind: 'put',
          collection: 'tasks',
          id: task.id,
          data: task as unknown as Record<string, unknown>,
          expectedVersion: taskVersion,
        },
      ],
      events: [
        {
          type: EVENT_TASK_CHANGED,
          source: TASKS_KIT.id,
          traceId: ctx.traceId,
          payload,
        },
      ],
      fence,
    });
  }

  const claimKey = keyOf(ctx.tenantId, runId);
  claims.set(claimKey, epoch);
  try {
    return await executor(ctx, task, run);
  } finally {
    if (claims.get(claimKey) === epoch) claims.delete(claimKey);
  }
};
