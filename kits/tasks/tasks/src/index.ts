import {
  BUDGET_EVENTS,
  BUDGET_HALT_CODE_PREFIX,
  budgetScopeFor,
  EVENT_BUDGET_EXCEEDED,
  EVENT_KILL_SWITCH_CHANGED,
  HALT_KILL_SWITCH_ACTIVE,
  type BudgetExceededPayload,
  type KillSwitchChangedPayload,
} from '@nsym/contract-budget';
import { EXECUTOR_CONTRACT, EXECUTOR_PORT, type ExecutorPort } from '@nsym/contract-executor';
import {
  EVENT_OPERATION_CHANGED,
  OPERATIONS_CONTRACT,
  OPERATIONS_EVENTS,
  OPERATIONS_PORT,
  type OperationChangedPayload,
  type OperationsPort,
} from '@nsym/contract-operations';
import { SECRETS_CONTRACT, SECRETS_PORT, type SecretsPort } from '@nsym/contract-secrets';
import {
  CODE_EVAL_TRIAL_LEVEL_DENIED,
  CODE_INVALID_PROCEDURE_INPUT,
  CODE_INVALID_TASK_INPUT,
  CODE_INVALID_WORKER_ROLE,
  CODE_WORKER_ROLE_NOT_CREATABLE,
  COMPLETION_NEEDS_RECONCILIATION,
  describeInvalidTaskCriteria,
  EVENT_SIGNAL_RESOLVED,
  EVENT_TASK_CHANGED,
  MAX_AGENT_DEF_ID_LENGTH,
  MAX_PROCEDURE_INPUT_BYTES,
  POINT_OUTPUT_RELEASE,
  POINT_TASK_COMPLETE,
  TASK_STATUSES,
  TASK_TRANSITIONS,
  TASKS_CONTRACT,
  TASKS_EVENTS,
  TASKS_POINTS,
  TASKS_PORT,
  TASK_PROMPT_CONTEXT_KIND,
  TASK_PROMPT_ITEM_ID_PREFIX,
  TERMINAL_TASK_STATUSES,
  WORKER_ROLE_RE,
  type CompleteTaskPayload,
  type CompleteTaskResult,
  type CreateTaskInput,
  type EvalTrialRef,
  type ListTasksFilter,
  type OutputReleaseInput,
  type PruneTasksOptions,
  type PruneTasksResult,
  type RunCheckpoint,
  type RunRecord,
  type SignalResolvedPayload,
  type TaskChangedPayload,
  type TaskCompleteInput,
  type TaskExecutorFn,
  type TaskRecord,
  type TaskStatus,
  type TasksPort,
} from '@nsym/contract-tasks';
import {
  compareText,
  compareWorkspaceLevel,
  findUnsupportedJsonSchema,
  stableJson,
  StoreError,
  validateJsonValue,
  narrowestCapture,
  type FenceCheck,
  type KitDefinition,
  type KitManifest,
  type RuntimeContext,
  type WriteOp,
} from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const TASKS_KIT: KitManifest = kitJson as KitManifest;

/** The task state machine (`TASK_TRANSITIONS` in `@nsym/contract-tasks`, contract review #21). */
const ALLOWED_TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = TASK_TRANSITIONS;

/** Fields only `completeTask` may write: storing them anywhere else would skip the release guards. */
const OUTPUT_FIELDS = ['output', 'structuredOutput', 'evidenceIds'] as const;

/**
 * The only fields `transitionTask` may change. Everything else on a task (its prompt, context,
 * actor, session, capture, the signal that woke it) is set by `tasks` itself, never by a caller.
 */
const TRANSITION_PATCH_FIELDS: ReadonlySet<string> = new Set(['haltReason', 'haltCode', 'waitingFor', 'requeues']);

type TaskPatch = Partial<
  Pick<
    TaskRecord,
    'output' | 'structuredOutput' | 'evidenceIds' | 'haltReason' | 'haltCode' | 'waitingFor' | 'signal' | 'requeues'
  >
>;

/** Error code of a transition refused because the task is no longer in a status the caller expected. */
const TASK_STATUS_CHANGED = 'TASK_STATUS_CHANGED';

/** Error code of a `runTask` whose context acts for another actor than the task was created for. */
export const TASK_ACTOR_MISMATCH = 'TASK_ACTOR_MISMATCH';

/** `haltCode` of queued or waiting work halted because its budget scope ran out. */
export const HALT_BUDGET_EXCEEDED = `${BUDGET_HALT_CODE_PREFIX}EXCEEDED`;

/** Statuses of work that has not started or is parked: what the kill switch and budgets halt here. */
const PENDING_STATUSES: readonly TaskStatus[] = ['queued', 'waiting', 'reconciling'];
/** Non-terminal statuses that retention pruning must never remove. */
const ACTIVE_STATUSES: readonly TaskStatus[] = ['queued', 'running', 'waiting', 'reconciling'];
const DAY_MS = 24 * 60 * 60 * 1000;

function resolvePruneCutoff(ctx: RuntimeContext, options: PruneTasksOptions): string {
  if (options.beforeIso !== undefined && options.olderThanDays !== undefined) {
    throw new Error('pruneTasks accepts either olderThanDays or beforeIso, not both.');
  }
  if (options.beforeIso !== undefined) {
    const parsed = Date.parse(options.beforeIso);
    if (!Number.isFinite(parsed)) {
      throw new Error(`Invalid beforeIso timestamp: "${options.beforeIso}".`);
    }
    return new Date(parsed).toISOString();
  }
  if (options.olderThanDays !== undefined) {
    if (typeof options.olderThanDays !== 'number' || !Number.isFinite(options.olderThanDays) || options.olderThanDays < 0) {
      throw new Error(`olderThanDays must be a non-negative finite number, got ${options.olderThanDays}.`);
    }
    return new Date(ctx.nowMs() - options.olderThanDays * DAY_MS).toISOString();
  }
  throw new Error('pruneTasks requires either olderThanDays or beforeIso.');
}

const runFenceScope = (runId: string): string => `run:${runId}`;

/**
 * One document per `(kind, ref)` a task waits for or a signal resolves. A task parking itself and a
 * signal resolving both write it (compare-and-set), so whichever commits second sees the other: a
 * signal that resolves before its task has parked is not lost, the task goes straight back to `queued`.
 * A resolution wakes once: the tasks it woke are recorded as its consumers, and a later park on the
 * same kind and ref waits for the next resolution instead of reusing it.
 */
const SIGNAL_WAITS = 'signal_waits';

interface SignalResolution {
  /** The `signal.resolved` event id. */
  id?: string;
  outcome?: string;
  taskId?: string;
  resolvedBy?: string;
  /** Tasks this resolution woke (or is waking). Empty: no task has used it yet. */
  consumedBy?: string[];
}

interface SignalWait {
  kind: string;
  ref: string;
  /** The latest `signal.resolved` delivered for this kind and ref. */
  resolved?: SignalResolution;
}

const isUnconsumed = (resolution: SignalResolution): boolean => (resolution.consumedBy ?? []).length === 0;

const signalWaitId = (kind: string, ref: string): string => JSON.stringify([kind, ref]);

const isCasConflict = (err: unknown): boolean => (err as { code?: unknown } | undefined)?.code === 'CAS_CONFLICT';

/** Commits that race only on the wait document are retried this many times before giving up. */
const SIGNAL_WAIT_RETRIES = 4;

async function retryOnCasConflict<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!isCasConflict(err) || attempt >= SIGNAL_WAIT_RETRIES) throw err;
    }
  }
}

/** The root span of one run (claim, every step, final transition). */
const TASK_RUN_SPAN = 'task.run';

function validateProcedureInput(raw: unknown): Readonly<Record<string, unknown>> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw Object.assign(
      new Error('Task procedureInput must be a plain JSON object.'),
      { code: CODE_INVALID_PROCEDURE_INPUT }
    );
  }
  const serialized = stableJson(raw);
  const bytes = new TextEncoder().encode(serialized).byteLength;
  if (bytes > MAX_PROCEDURE_INPUT_BYTES) {
    throw Object.assign(
      new Error(`Task procedureInput exceeds ${MAX_PROCEDURE_INPUT_BYTES} bytes (${bytes} bytes).`),
      { code: CODE_INVALID_PROCEDURE_INPUT }
    );
  }
  return JSON.parse(serialized) as Readonly<Record<string, unknown>>;
}

export const tasksKit: KitDefinition = {
  manifest: TASKS_KIT,
  contracts: {
    ports: [TASKS_CONTRACT, EXECUTOR_CONTRACT, OPERATIONS_CONTRACT, SECRETS_CONTRACT],
    points: TASKS_POINTS,
    events: [...TASKS_EVENTS, ...BUDGET_EVENTS, ...OPERATIONS_EVENTS],
  },
  create(handles, config) {
    const allowedCreateRoles = new Set((config.allowedCreateRoles as readonly string[] | undefined) ?? []);

    /**
     * Every input check `createTask` runs before writing (shared with `checkCreateTask`). Each refusal
     * carries a code from `TASK_CREATE_REFUSAL_CODES`.
     */
    const checkedCreateInput = (
      input: CreateTaskInput
    ): {
      readonly workerRole?: string;
      readonly procedureInput?: Readonly<Record<string, unknown>>;
      readonly evalTrial?: EvalTrialRef;
    } => {
      if (input.outputSchema !== undefined) {
        const issues = findUnsupportedJsonSchema(input.outputSchema);
        if (issues.length > 0) {
          throw Object.assign(new Error(`Task outputSchema cannot be enforced: ${issues.join(' ')}`), {
            code: CODE_INVALID_TASK_INPUT,
          });
        }
      }
      if (input.acceptanceCriteria !== undefined) {
        const invalid = describeInvalidTaskCriteria(input.acceptanceCriteria);
        if (invalid !== undefined) {
          throw Object.assign(new Error(`Task ${invalid}`), { code: CODE_INVALID_TASK_INPUT });
        }
      }
      // The prompt reaches the executor as a context item of its own: no context item may pose as it.
      const posing = (input.contextItems ?? []).filter(
        (item) =>
          item?.kind === TASK_PROMPT_CONTEXT_KIND ||
          (typeof item?.id === 'string' && item.id.startsWith(TASK_PROMPT_ITEM_ID_PREFIX))
      );
      if (posing.length > 0) {
        throw Object.assign(
          new Error(
            `Task context items cannot use the kind "${TASK_PROMPT_CONTEXT_KIND}" or an id starting "${TASK_PROMPT_ITEM_ID_PREFIX}" (reserved for the task prompt): ${posing.map((item) => `"${item.id}"`).join(', ')}.`
          ),
          { code: CODE_INVALID_TASK_INPUT }
        );
      }
      if (input.agentDefId !== undefined) {
        if (
          typeof input.agentDefId !== 'string' ||
          input.agentDefId.trim().length === 0 ||
          input.agentDefId.length > MAX_AGENT_DEF_ID_LENGTH
        ) {
          throw Object.assign(
            new Error(
              `Task agentDefId must be a non-empty string up to ${MAX_AGENT_DEF_ID_LENGTH} characters, got ${JSON.stringify(input.agentDefId)}.`
            ),
            { code: CODE_INVALID_TASK_INPUT }
          );
        }
      }
      let workerRole: string | undefined;
      if (input.workerRole !== undefined) {
        if (typeof input.workerRole !== 'string' || !WORKER_ROLE_RE.test(input.workerRole)) {
          throw Object.assign(
            new Error(`Invalid task workerRole ${JSON.stringify(input.workerRole)}: must match ${WORKER_ROLE_RE.source}.`),
            { code: CODE_INVALID_WORKER_ROLE }
          );
        }
        if (!allowedCreateRoles.has('*') && !allowedCreateRoles.has(input.workerRole)) {
          throw Object.assign(
            new Error(`This workspace is not allowed to create tasks for workerRole "${input.workerRole}".`),
            { code: CODE_WORKER_ROLE_NOT_CREATABLE }
          );
        }
        workerRole = input.workerRole;
      }
      const procedureInput =
        input.procedureInput !== undefined ? validateProcedureInput(input.procedureInput) : undefined;
      let evalTrial: EvalTrialRef | undefined;
      if (input.evalTrial !== undefined) {
        const raw = input.evalTrial;
        if (
          raw === null ||
          typeof raw !== 'object' ||
          Array.isArray(raw) ||
          typeof raw.evalRunId !== 'string' ||
          raw.evalRunId.trim().length === 0 ||
          typeof raw.caseId !== 'string' ||
          raw.caseId.trim().length === 0 ||
          typeof raw.attempt !== 'number' ||
          !Number.isInteger(raw.attempt) ||
          raw.attempt < 1 ||
          (raw.arm !== undefined && raw.arm !== 'candidate' && raw.arm !== 'baseline')
        ) {
          throw Object.assign(
            new Error('Task evalTrial must carry non-empty evalRunId, caseId, positive integer attempt, and optional arm ("candidate" | "baseline").'),
            { code: CODE_INVALID_TASK_INPUT }
          );
        }
        let target: EvalTrialRef['target'] | undefined;
        if (raw.target !== undefined) {
          const rt = raw.target;
          if (
            rt === null ||
            typeof rt !== 'object' ||
            Array.isArray(rt) ||
            (rt.kind !== 'agent_def' &&
              rt.kind !== 'skill' &&
              rt.kind !== 'rule_table' &&
              rt.kind !== 'model_route' &&
              rt.kind !== 'constraint_set') ||
            typeof rt.id !== 'string' ||
            rt.id.trim().length === 0 ||
            rt.id.length > MAX_AGENT_DEF_ID_LENGTH
          ) {
            throw Object.assign(
              new Error(
                `Task evalTrial.target must carry a valid kind ("agent_def" | "skill" | "rule_table" | "model_route" | "constraint_set") and non-empty id up to ${MAX_AGENT_DEF_ID_LENGTH} characters.`
              ),
              { code: CODE_INVALID_TASK_INPUT }
            );
          }
          target = { kind: rt.kind, id: rt.id.trim() };
        }
        evalTrial = {
          evalRunId: raw.evalRunId.trim(),
          caseId: raw.caseId.trim(),
          attempt: raw.attempt,
          ...(raw.arm !== undefined ? { arm: raw.arm } : {}),
          ...(target !== undefined ? { target } : {}),
        };
      }
      return {
        ...(workerRole !== undefined ? { workerRole } : {}),
        ...(procedureInput !== undefined ? { procedureInput } : {}),
        ...(evalTrial !== undefined ? { evalTrial } : {}),
      };
    };
    let registeredExecutor: TaskExecutorFn | undefined;
    /** Runs this instance is executing right now (tenant + run id) and the fence epoch each claim holds. */
    const claims = new Map<string, number>();
    /** `runTask` calls in progress (tenant + task id): concurrent callers share one execution. */
    const inFlight = new Map<string, Promise<TaskRecord>>();
    const keyOf = (tenantId: string, id: string): string => `${tenantId}\u0000${id}`;

    const claimFence = (ctx: RuntimeContext, runId: string): FenceCheck | undefined => {
      const epoch = claims.get(keyOf(ctx.tenantId, runId));
      return epoch === undefined ? undefined : { scope: runFenceScope(runId), epoch };
    };

    const resolveExecutor = (): TaskExecutorFn | undefined => {
      const port = handles.getPort<ExecutorPort>(EXECUTOR_PORT);
      if (port) return (ctx, task, run) => port.executeTask(ctx, task, run);
      return registeredExecutor;
    };

    /**
     * The only code path that changes a task's status. A terminal status closes the active run in the
     * same commit (with `finalCheckpoint`, if given). Writes on a run this instance executes carry its
     * claim's fence; closing a run someone else may be executing takes the fence first, which cuts
     * that executor off.
     */
    const applyTransition = async (
      ctx: RuntimeContext,
      taskId: string,
      status: TaskStatus,
      patch: TaskPatch,
      finalCheckpoint?: RunCheckpoint,
      onlyFrom?: readonly TaskStatus[]
    ): Promise<TaskRecord> => {
      const store = handles.storeFor(ctx);
      const existing = await store.get<TaskRecord>('tasks', taskId);
      if (!existing) throw Object.assign(new Error(`Task "${taskId}" not found.`), { code: 'TASK_NOT_FOUND' });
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

      const updated: TaskRecord = {
        ...existing.data,
        ...effectivePatch,
        status: target,
        updatedAt: ctx.nowIso(),
      };
      // The requeue count describes only a task put back in the queue by its executor.
      if (target !== 'queued' || effectivePatch.requeues === undefined) delete updated.requeues;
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

      let fence = updated.activeRunId ? claimFence(ctx, updated.activeRunId) : undefined;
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

    /** Claims the task's run for this execution (creating it if needed) and runs the executor. */
    const executeRun = async (ctx: RuntimeContext, taskId: string): Promise<TaskRecord> => {
      const executor = resolveExecutor();
      if (!executor) {
        throw new Error(
          `No task executor: load a kit providing ${EXECUTOR_PORT} (such as harness) or call registerExecutor.`
        );
      }
      const store = handles.storeFor(ctx);
      const taskDoc = await store.get<TaskRecord>('tasks', taskId);
      if (!taskDoc) throw Object.assign(new Error(`Task "${taskId}" not found.`), { code: 'TASK_NOT_FOUND' });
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
        return applyTransition(ctx, taskId, 'failed', {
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
          const final = await claimAndExecute(span.ctx, executor, taskDoc.version, task, runId, existingRun);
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
    const claimAndExecute = async (
      ctx: RuntimeContext,
      executor: TaskExecutorFn,
      taskVersion: number,
      claimedTask: TaskRecord,
      runId: string,
      existingRun: { data: RunRecord; version: number } | undefined
    ): Promise<TaskRecord> => {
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
          const { haltCode: _hc, haltReason: _hr, requeues: _rq, ...restTask } = task;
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

    const tasksPort: TasksPort = {
      async checkCreateTask(_ctx: RuntimeContext, input: CreateTaskInput): Promise<void> {
        checkedCreateInput(input);
      },

      async createTask(ctx: RuntimeContext, input: CreateTaskInput): Promise<TaskRecord> {
        const checked = checkedCreateInput(input);
        let workerRole = checked.workerRole;
        const procedureInput = checked.procedureInput;
        let evalTrial = checked.evalTrial;
        let goalId = input.goalId;
        let scopeId = input.scopeId;
        // Children created inside a live trial ALWAYS inherit the parent's trial marker, trial
        // role, and trial budget scope (clearing any goalId that would override `eval:<evalRunId>`),
        // so a trial task cannot escape its sandbox role or budget cap via delegation/subtasks.
        if (ctx.taskId !== undefined) {
          const parentDoc = await handles.storeFor(ctx).get<TaskRecord>('tasks', ctx.taskId);
          if (parentDoc?.data.evalTrial !== undefined) {
            evalTrial = parentDoc.data.evalTrial;
            if (parentDoc.data.workerRole !== undefined) {
              workerRole = parentDoc.data.workerRole;
            }
            if (parentDoc.data.scopeId !== undefined) {
              scopeId = parentDoc.data.scopeId;
              goalId = undefined;
            }
          }
        }
        const agentDefId = input.agentDefId?.trim();
        const nowIso = ctx.nowIso();
        const id = input.id ?? ctx.nextId('task');
        const task: TaskRecord = {
          id,
          tenantId: ctx.tenantId,
          status: 'queued',
          prompt: input.prompt,
          contextItems: input.contextItems ? [...input.contextItems] : [],
          goalId,
          ...(scopeId !== undefined ? { scopeId } : {}),
          ...(agentDefId !== undefined ? { agentDefId } : {}),
          ...(workerRole !== undefined ? { workerRole } : {}),
          ...(procedureInput !== undefined ? { procedureInput } : {}),
          ...(input.outputSchema !== undefined ? { outputSchema: structuredClone(input.outputSchema) } : {}),
          ...(input.acceptanceCriteria !== undefined && input.acceptanceCriteria.length > 0
            ? { acceptanceCriteria: structuredClone(input.acceptanceCriteria) }
            : {}),
          ...(ctx.actorId !== undefined ? { actorId: ctx.actorId } : {}),
          // A trial belongs to no person's session, so session summaries never count it.
          ...(ctx.sessionId !== undefined && evalTrial === undefined ? { sessionId: ctx.sessionId } : {}),
          ...(ctx.capture !== undefined && ctx.capture !== 'content' ? { capture: ctx.capture } : {}),
          ...(ctx.mode !== undefined && ctx.mode !== 'live' ? { mode: ctx.mode } : {}),
          ...(evalTrial !== undefined ? { evalTrial } : {}),
          createdAt: nowIso,
          updatedAt: nowIso,
        };

        const payload: TaskChangedPayload = {
          taskId: id,
          status: task.status,
          ...(task.goalId !== undefined ? { goalId: task.goalId } : {}),
          ...(task.scopeId !== undefined ? { scopeId: task.scopeId } : {}),
          ...(task.workerRole !== undefined ? { workerRole: task.workerRole } : {}),
          ...(task.evalTrial !== undefined ? { evalRunId: task.evalTrial.evalRunId } : {}),
        };
        await handles.storeFor(ctx).commit({
          writes: [
            {
              kind: 'put',
              collection: 'tasks',
              id,
              data: task as unknown as Record<string, unknown>,
              expectedVersion: 0,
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
        });

        return task;
      },

      async getTask(ctx, taskId) {
        const doc = await handles.storeFor(ctx).get<TaskRecord>('tasks', taskId);
        return doc?.data;
      },

      async getRun(ctx, runId) {
        const doc = await handles.storeFor(ctx).get<RunRecord>('runs', runId);
        return doc?.data;
      },

      async getLatestRunForTask(ctx, taskId) {
        const docs = await handles.storeFor(ctx).query<RunRecord>('runs', { index: 'by_task', values: [taskId] });
        if (docs.length === 0) return undefined;
        const sorted = [...docs].sort((a, b) => compareText(a.data.createdAt, b.data.createdAt));
        return sorted[sorted.length - 1]!.data;
      },

      async saveCheckpoint(ctx, runId, checkpoint: RunCheckpoint): Promise<RunRecord> {
        const store = handles.storeFor(ctx);
        const fence = claimFence(ctx, runId);
        if (!fence) {
          throw new Error(
            `Run "${runId}" is not being executed here: only the executor running it (inside runTask) writes its checkpoint.`
          );
        }
        const existing = await store.get<RunRecord>('runs', runId);
        if (!existing) throw new Error(`Run "${runId}" not found.`);
        if (existing.data.status !== 'running') {
          throw new Error(`Run "${runId}" is ${existing.data.status}; its checkpoint is final.`);
        }
        const nextCheckpoint = structuredClone(checkpoint);
        // Taint is monotonic: once a run has ingested untrusted data it can never clear `tainted`.
        nextCheckpoint.tainted = existing.data.checkpoint.tainted || nextCheckpoint.tainted;
        const updated: RunRecord = {
          ...existing.data,
          checkpoint: nextCheckpoint,
          updatedAt: ctx.nowIso(),
        };
        await store.commit({
          writes: [
            {
              kind: 'put',
              collection: 'runs',
              id: runId,
              data: updated as unknown as Record<string, unknown>,
              expectedVersion: existing.version,
            },
          ],
          fence,
        });
        return updated;
      },

      async transitionTask(ctx, taskId, status, patch = {}): Promise<TaskRecord> {
        if (status === 'completed') {
          // Completion must pass the `output.release` and `task.complete` guards; this door would skip them.
          throw new Error(
            `Task "${taskId}" cannot be moved to "completed" with transitionTask; use completeTask.`
          );
        }
        const smuggled = OUTPUT_FIELDS.filter((field) => Object.hasOwn(patch, field));
        if (smuggled.length > 0) {
          throw new Error(
            `Task "${taskId}": ${smuggled.join(', ')} can only be stored by completeTask, where the output.release guards run.`
          );
        }
        const foreign = Object.keys(patch).filter((field) => !TRANSITION_PATCH_FIELDS.has(field));
        if (foreign.length > 0) {
          throw new Error(
            `Task "${taskId}": transitionTask changes only ${[...TRANSITION_PATCH_FIELDS].join(', ')}, not ${foreign.join(', ')}.`
          );
        }
        // Copied field by field, so nothing but the allowed fields reaches the stored record.
        const allowed: TaskPatch = {};
        if (Object.hasOwn(patch, 'haltReason')) allowed.haltReason = patch.haltReason;
        if (Object.hasOwn(patch, 'haltCode')) allowed.haltCode = patch.haltCode;
        if (Object.hasOwn(patch, 'waitingFor')) {
          const w = patch.waitingFor;
          if (w !== undefined && (typeof w?.kind !== 'string' || typeof w.ref !== 'string')) {
            throw new Error(`Task "${taskId}": waitingFor needs a string kind and ref.`);
          }
          allowed.waitingFor = w === undefined ? undefined : { kind: w.kind, ref: w.ref };
        }
        if (Object.hasOwn(patch, 'requeues') && patch.requeues !== undefined) {
          const n = patch.requeues;
          if (status !== 'queued' || typeof n !== 'number' || !Number.isInteger(n) || n < 0) {
            throw new Error(`Task "${taskId}": requeues is a non-negative integer, given only when moving to "queued".`);
          }
          allowed.requeues = n;
        }
        // A park races a signal's resolution on the wait document: a conflict re-reads and decides again.
        return status === 'waiting'
          ? retryOnCasConflict(() => applyTransition(ctx, taskId, status, allowed))
          : applyTransition(ctx, taskId, status, allowed);
      },

      async completeTask(ctx, taskId, payload: CompleteTaskPayload): Promise<CompleteTaskResult> {
        const store = handles.storeFor(ctx);
        const existingDoc = await store.get<TaskRecord>('tasks', taskId);
        if (!existingDoc) throw Object.assign(new Error(`Task "${taskId}" not found.`), { code: 'TASK_NOT_FOUND' });
        const existing = existingDoc.data;
        // Checked before the guards run, so a task that cannot complete costs them nothing.
        if (!ALLOWED_TRANSITIONS[existing.status]?.includes('completed')) {
          throw new Error(
            `Illegal task transition "${existing.status}" -> "completed" for task "${taskId}".`
          );
        }

        const { output, structuredOutput } = payload;
        // review #50: each observation counts once, however often a completion cites it.
        const evidenceIds = [...new Set(payload.evidenceIds ?? [])];
        const refuse = (code: string, reason: string): CompleteTaskResult => ({
          completed: false,
          task: existing,
          code,
          reason,
        });

        // 1. An answer must exist: an empty or truncated-to-nothing turn is not a completion.
        const hasText = typeof output === 'string' && output.trim().length > 0;
        if (!hasText && structuredOutput === undefined) {
          return refuse('EMPTY_OUTPUT', 'A completion needs a non-empty output or a structured output.');
        }

        // 2. Structured output must match the task's schema, whichever executor or model produced it.
        if (existing.outputSchema) {
          const errors =
            structuredOutput === undefined
              ? ['$: no structured output was given.']
              : validateJsonValue(existing.outputSchema, structuredOutput);
          if (errors.length > 0) {
            return refuse(
              'OUTPUT_SCHEMA_INVALID',
              `Structured output does not match the task outputSchema: ${errors.join(' ')}`
            );
          }
        }

        // 3. Cited evidence must be a successful observation already persisted on this run
        //    (never trusted from caller-supplied `finalCheckpoint`, and refused if no run exists).
        const runId = existing.activeRunId;
        const runDoc = runId ? await store.get<RunRecord>('runs', runId) : undefined;
        if (evidenceIds.length > 0) {
          const observations = runDoc?.data.checkpoint.observations ?? [];
          const okIds = new Set(observations.filter((o) => o.status === 'ok').map((o) => o.id));
          const unknown = evidenceIds.filter((id) => !okIds.has(id));
          if (unknown.length > 0) {
            return refuse(
              'EVIDENCE_NOT_OBSERVED',
              runDoc
                ? `Evidence ${unknown.map((id) => `"${id}"`).join(', ')} is not a successful observation of run "${runDoc.id}".`
                : `Evidence ${unknown.map((id) => `"${id}"`).join(', ')} cannot be verified because task "${taskId}" has no persisted run observations.`
            );
          }
        }

        // Pre-check the held fence before running guards so a superseded executor cannot trigger
        // Phase 2 guard commits before `applyTransition` rejects it with `FENCE_STALE`.
        if (runId) {
          const heldFence = claimFence(ctx, runId);
          if (heldFence) {
            const currentEpoch = await store.getFenceEpoch(heldFence.scope);
            if (currentEpoch !== heldFence.epoch) {
              throw new StoreError(
                'FENCE_STALE',
                `Stale fence epoch for scope "${heldFence.scope}": expected ${currentEpoch}, got ${heldFence.epoch}.`,
                { scope: heldFence.scope, expectedEpoch: currentEpoch, providedEpoch: heldFence.epoch }
              );
            }
          }
        }

        // 4. Release guards (secret leak, taint, tenant DLP) run here, so no executor can skip them.
        //    Warm tenant static secrets outside Phase 1 before running output.release so cold or
        //    stale processes always have up-to-date redaction sets while keeping Phase 1 read-only.
        const secrets = handles.getPort<SecretsPort>(SECRETS_PORT);
        if (secrets?.warmTenant) {
          await secrets.warmTenant(ctx);
        }
        //    Taint only ever grows: what the run already persisted counts even if the caller says otherwise.
        const tainted = runDoc?.data.checkpoint.tainted === true || payload.finalCheckpoint?.tainted === true;
        const releaseInput: OutputReleaseInput = {
          taskId,
          runId,
          text: output ?? '',
          structured: structuredOutput,
          tainted,
        };
        const release = await handles.runGuards(POINT_OUTPUT_RELEASE, ctx, releaseInput);
        if (release.decision !== 'allow') {
          const code = release.code ?? 'OUTPUT_BLOCKED';
          // The candidate is not persisted anywhere: the final checkpoint is dropped with it.
          const blocked = await applyTransition(ctx, taskId, 'blocked_output', {
            haltCode: code,
            haltReason: release.reason,
          });
          return { completed: false, task: blocked, code, reason: release.reason };
        }

        // 5. Completion guards (authority, validators).
        const persistedObservations = runDoc?.data.checkpoint.observations ?? [];
        const completeInput: TaskCompleteInput = {
          taskId,
          goalId: existing.goalId,
          output,
          structuredOutput,
          evidenceIds,
          observations: persistedObservations,
          ...(existing.acceptanceCriteria !== undefined ? { acceptanceCriteria: existing.acceptanceCriteria } : {}),
        };
        const guardRes = await handles.runGuards(POINT_TASK_COMPLETE, ctx, completeInput);
        if (guardRes.decision !== 'allow') {
          const code = guardRes.code ?? 'COMPLETION_BLOCKED';
          const reason = guardRes.reason ?? 'Completion was not allowed.';
          if (code === COMPLETION_NEEDS_RECONCILIATION && existing.status === 'running') {
            const reconciling = await applyTransition(ctx, taskId, 'reconciling', {
              haltCode: code,
              haltReason: reason,
            });
            return { completed: false, task: reconciling, code, reason };
          }
          return refuse(code, reason);
        }

        const completedTask = await applyTransition(
          ctx,
          taskId,
          'completed',
          { output, structuredOutput, evidenceIds },
          payload.finalCheckpoint
        );
        return { completed: true, task: completedTask };
      },

      registerExecutor(fn) {
        if (registeredExecutor) {
          throw new Error('A task executor is already registered with tasks@1.');
        }
        if (handles.getPort(EXECUTOR_PORT)) {
          throw new Error(`A task executor is already registered: a loaded kit provides ${EXECUTOR_PORT}.`);
        }
        registeredExecutor = fn;
      },

      async runTask(ctx, taskId): Promise<TaskRecord> {
        // Authenticate the context before checking `inFlight` so a forged, swapped-tenant, or
        // different-actor context can never attach to another caller's active execution.
        handles.storeFor(ctx);
        const key = `${ctx.tenantId}\u0000${ctx.actorId ?? ''}\u0000${ctx.mode ?? 'live'}\u0000${taskId}`;
        const pending = inFlight.get(key);
        if (pending) return pending;
        const execution = executeRun(ctx, taskId).finally(() => inFlight.delete(key));
        inFlight.set(key, execution);
        return execution;
      },

      async pruneTasks(ctx, options): Promise<PruneTasksResult> {
        const before = resolvePruneCutoff(ctx, options);
        const store = handles.storeFor(ctx);
        let keptTasks = 0;
        for (const status of ACTIVE_STATUSES) {
          const docs = await store.query<TaskRecord>('tasks', { index: 'by_status', values: [status] });
          keptTasks += docs.length;
        }
        let removedTasks = 0;
        let removedRuns = 0;
        for (const status of TERMINAL_TASK_STATUSES) {
          const docs = await store.query<TaskRecord>('tasks', { index: 'by_status', values: [status] });
          for (const taskDoc of docs) {
            if ((taskDoc.data.updatedAt ?? '') >= before) {
              keptTasks++;
              continue;
            }
            const runs = await store.query<RunRecord>('runs', { index: 'by_task', values: [taskDoc.id] });
            const writes: WriteOp[] = [
              { kind: 'delete', collection: 'tasks', id: taskDoc.id, expectedVersion: taskDoc.version },
              ...runs.map(
                (runDoc): WriteOp => ({
                  kind: 'delete',
                  collection: 'runs',
                  id: runDoc.id,
                  expectedVersion: runDoc.version,
                })
              ),
            ];
            try {
              await store.commit({ writes });
              removedTasks++;
              removedRuns += runs.length;
            } catch (err) {
              if (!isCasConflict(err)) throw err;
              keptTasks++;
            }
          }
        }
        return { before, removedTasks, removedRuns, keptTasks };
      },

      async haltTrialTasks(ctx, evalRunId, halt): Promise<readonly string[]> {
        const store = handles.storeFor(ctx);
        const halted: string[] = [];
        const seen = new Set<string>();
        for (const status of ACTIVE_STATUSES) {
          for (const doc of await store.query<TaskRecord>('tasks', { index: 'by_status', values: [status] })) {
            if (seen.has(doc.id) || doc.data.evalTrial?.evalRunId !== evalRunId) continue;
            seen.add(doc.id);
            for (let attempt = 0; attempt < SIGNAL_WAIT_RETRIES; attempt++) {
              const current = await store.get<TaskRecord>('tasks', doc.id);
              if (!current || !ACTIVE_STATUSES.includes(current.data.status) || current.data.evalTrial?.evalRunId !== evalRunId) {
                break;
              }
              const { runId: _cause, sessionId: _causeSession, ...cause } = ctx;
              const haltCtx: RuntimeContext = {
                ...cause,
                taskId: doc.id,
                ...(current.data.activeRunId !== undefined ? { runId: current.data.activeRunId } : {}),
                ...(current.data.mode !== undefined && current.data.mode !== 'live' ? { mode: current.data.mode } : {}),
                capture: narrowestCapture(ctx.capture, current.data.capture),
              };
              try {
                await applyTransition(
                  haltCtx,
                  doc.id,
                  'halted',
                  { haltCode: halt.haltCode, haltReason: halt.haltReason },
                  undefined,
                  ACTIVE_STATUSES
                );
                halted.push(doc.id);
                break;
              } catch (err) {
                if (isCasConflict(err) || (err as { code?: unknown }).code === TASK_STATUS_CHANGED) {
                  continue;
                }
                const after = await store.get<TaskRecord>('tasks', doc.id);
                if (!after || !ACTIVE_STATUSES.includes(after.data.status)) break;
                throw err;
              }
            }
          }
        }
        return halted;
      },

      async listTasks(ctx, filter: ListTasksFilter = {}): Promise<readonly TaskRecord[]> {
        const store = handles.storeFor(ctx);
        const statuses: readonly TaskStatus[] = filter.status !== undefined ? [filter.status] : TASK_STATUSES;
        const limit =
          filter.limit !== undefined && Number.isInteger(filter.limit) && filter.limit > 0
            ? Math.min(filter.limit, 200)
            : 50;
        const items: TaskRecord[] = [];
        const seen = new Set<string>();
        for (const status of statuses) {
          const docs = await store.query<TaskRecord>('tasks', { index: 'by_status', values: [status] });
          for (const doc of docs) {
            if (seen.has(doc.id)) continue;
            seen.add(doc.id);
            const t = doc.data;
            if (!filter.includeTrials && t.evalTrial !== undefined) continue;
            if (filter.goalId !== undefined && t.goalId !== filter.goalId) continue;
            if (filter.workerRole !== undefined && t.workerRole !== filter.workerRole) continue;
            if (filter.actorId !== undefined && t.actorId !== filter.actorId) continue;
            if (filter.afterId !== undefined && compareText(t.id, filter.afterId) >= 0) continue;
            items.push(t);
          }
        }
        items.sort((a, b) => compareText(b.id, a.id));
        return items.slice(0, limit);
      },
    };

    /** Halts every queued or waiting task of the context's tenant that `inScope` picks. */
    const haltPending = async (
      ctx: RuntimeContext,
      haltCode: string,
      haltReason: string,
      inScope: (task: TaskRecord) => boolean
    ): Promise<void> => {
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
            await applyTransition(haltCtx, doc.id, 'halted', { haltCode, haltReason }, undefined, PENDING_STATUSES);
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

    return {
      ports: { [TASKS_PORT]: tasksPort },
      events: {
        /**
         * Wakes the waiting tasks the signal resolves. The resolution is recorded with the tasks it
         * wakes as its consumers; a repeated delivery wakes only those (if one was not woken yet),
         * never a task that parked on the same kind and ref afterwards.
         */
        // review #46: a task waits in `reconciling` while an operation it started has an unknown
        // outcome. When the last such operation is settled (an operator reconciled it), the task is
        // queued again, so its run resumes and finishes (and its reservation is released then) instead
        // of staying parked with a running run until someone moves it by hand.
        [EVENT_OPERATION_CHANGED]: async (ev, ctx) => {
          const changed = (ev.payload ?? {}) as Partial<OperationChangedPayload>;
          if (typeof changed.taskId !== 'string') return;
          if (changed.status !== 'CONFIRMED' && changed.status !== 'REJECTED') return;
          const operations = handles.getPort<OperationsPort>(OPERATIONS_PORT);
          if (!operations) return;
          const task = (await handles.storeFor(ctx).get<TaskRecord>('tasks', changed.taskId))?.data;
          if (task?.status !== 'reconciling') return;
          const ops = await operations.listOperations(ctx, { taskId: changed.taskId });
          if (ops.some((op) => op.status === 'UNKNOWN' || op.status === 'PREPARED')) return;
          try {
            await applyTransition(ctx, changed.taskId, 'queued', {}, undefined, ['reconciling']);
          } catch (err) {
            // Moved on meanwhile (resumed or halted by hand, or by a concurrent delivery): leave it.
            if ((err as { code?: unknown }).code !== TASK_STATUS_CHANGED) throw err;
          }
        },

        [EVENT_SIGNAL_RESOLVED]: async (ev, ctx) => {
          const signal = (ev.payload ?? {}) as Partial<SignalResolvedPayload>;
          if (typeof signal.kind !== 'string' || typeof signal.ref !== 'string') return;
          const { kind, ref } = signal;
          const targetTaskId = typeof signal.taskId === 'string' ? signal.taskId : undefined;
          const store = handles.storeFor(ctx);
          const id = signalWaitId(kind, ref);
          const waitsHere = (task: TaskRecord): boolean =>
            task.status === 'waiting' && task.waitingFor?.kind === kind && task.waitingFor.ref === ref;
          // Recorded first, so a task that parks on this signal after this point finds it resolved (and
          // uses it only if nothing was waiting for it), and one that parked before is found here (the
          // wait document orders the two).
          let toWake: { data: TaskRecord }[] = [];
          await retryOnCasConflict(async () => {
            const waitDoc = await store.get<SignalWait>(SIGNAL_WAITS, id);
            const previous = waitDoc?.data.resolved;
            const repeated = previous?.id === ev.id;
            const resolution: SignalResolution = repeated
              ? previous!
              : {
                  id: ev.id,
                  ...(signal.outcome !== undefined ? { outcome: signal.outcome } : {}),
                  ...(targetTaskId !== undefined ? { taskId: targetTaskId } : {}),
                  ...(ev.actorId !== undefined && signal.byClock !== true ? { resolvedBy: ev.actorId } : {}),
                };
            const candidates =
              targetTaskId !== undefined
                ? [await store.get<TaskRecord>('tasks', targetTaskId)].filter((d) => d !== undefined)
                : await store.query<TaskRecord>('tasks', { index: 'by_wait_ref', values: [ref] });
            const consumers = resolution.consumedBy ?? [];
            toWake = candidates.filter(
              (doc) =>
                waitsHere(doc.data) &&
                doc.data.signal?.resolutionId !== ev.id &&
                (consumers.length === 0 || consumers.includes(doc.id))
            );
            const consumedBy = [...new Set([...consumers, ...toWake.map((doc) => doc.data.id)])];
            if (repeated && consumedBy.length === consumers.length) return;
            const next: SignalWait = {
              kind,
              ref,
              resolved: { ...resolution, ...(consumedBy.length > 0 ? { consumedBy } : {}) },
            };
            await store.commit({
              writes: [
                {
                  kind: 'put',
                  collection: SIGNAL_WAITS,
                  id,
                  data: next as unknown as Record<string, unknown>,
                  expectedVersion: waitDoc?.version ?? 0,
                },
              ],
            });
          });
          for (const doc of toWake) {
            // Scope the wake event to the woken task's id, run, session and capture (the resolver's
            // actor stays on the kernel binding as the waker, while `runTask` runs for `task.actorId`).
            const { runId: _resolverRun, sessionId: _resolverSession, ...resolver } = ctx;
            const wakeCtx: RuntimeContext = {
              ...resolver,
              taskId: doc.data.id,
              ...(doc.data.activeRunId !== undefined ? { runId: doc.data.activeRunId } : {}),
              ...(doc.data.sessionId !== undefined ? { sessionId: doc.data.sessionId } : {}),
              ...(doc.data.mode !== undefined && doc.data.mode !== 'live' ? { mode: doc.data.mode } : {}),
              capture: narrowestCapture(ctx.capture, doc.data.capture),
            };
            try {
              await applyTransition(
                wakeCtx,
                doc.data.id,
                'queued',
                {
                  waitingFor: undefined,
                  signal: {
                    kind,
                    ref,
                    ...(signal.outcome !== undefined ? { outcome: signal.outcome } : {}),
                    ...(ev.actorId !== undefined && signal.byClock !== true ? { resolvedBy: ev.actorId } : {}),
                    resolutionId: ev.id,
                  },
                },
                undefined,
                ['waiting']
              );
            } catch (err) {
              // No longer waiting (halted, or woken some other way): nothing to wake.
              if ((err as { code?: unknown }).code !== TASK_STATUS_CHANGED) throw err;
            }
          }
        },
        /** An operator stop: work that has not started does not start. */
        [EVENT_KILL_SWITCH_CHANGED]: async (ev, ctx) => {
          const change = (ev.payload ?? {}) as Partial<KillSwitchChangedPayload>;
          if (change.enabled !== true) return;
          await haltPending(ctx, HALT_KILL_SWITCH_ACTIVE, change.reason ?? 'The kill switch is on.', () => true);
        },
        /** A spent budget: pending work charged to that scope does not start. */
        [EVENT_BUDGET_EXCEEDED]: async (ev, ctx) => {
          const exceeded = (ev.payload ?? {}) as Partial<BudgetExceededPayload>;
          if (typeof exceeded.scopeId !== 'string') return;
          await haltPending(
            ctx,
            HALT_BUDGET_EXCEEDED,
            `The budget of scope "${exceeded.scopeId}" is spent.`,
            (task) =>
              budgetScopeFor({
                ...(task.goalId !== undefined ? { goalId: task.goalId } : {}),
                ...(task.scopeId !== undefined ? { scopeId: task.scopeId } : {}),
                taskId: task.id,
              }) === exceeded.scopeId
          );
        },
      },
    };
  },
};

export function createTasksKit(): KitDefinition {
  return tasksKit;
}

export default tasksKit;
