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
  EVENT_SIGNAL_RESOLVED,
  EVENT_TASK_CHANGED,
  POINT_OUTPUT_RELEASE,
  POINT_TASK_COMPLETE,
  TASKS_CONTRACT,
  TASKS_EVENTS,
  TASKS_POINTS,
  TASKS_PORT,
  TERMINAL_TASK_STATUSES,
  type CompleteTaskPayload,
  type CompleteTaskResult,
  type CreateTaskInput,
  type OutputReleaseInput,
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
  findUnsupportedJsonSchema,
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

/**
 * The task state machine. Terminal states have no way out. A signal wakes a `waiting` task back to
 * `queued`; the kill switch or an exhausted budget halts work that has not started (`queued`) or is
 * parked (`waiting`).
 */
const ALLOWED_TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  queued: ['running', 'halted', 'failed'],
  running: ['waiting', 'reconciling', 'completed', 'halted', 'blocked_output', 'failed'],
  waiting: ['queued', 'running', 'halted', 'failed'],
  reconciling: ['running', 'failed'],
  completed: [],
  halted: [],
  blocked_output: [],
  failed: [],
};

/** Fields only `completeTask` may write: storing them anywhere else would skip the release guards. */
const OUTPUT_FIELDS = ['output', 'structuredOutput', 'evidenceIds'] as const;

type TaskPatch = Partial<
  Pick<TaskRecord, 'output' | 'structuredOutput' | 'evidenceIds' | 'haltReason' | 'haltCode' | 'waitingFor' | 'signal'>
>;

/** `haltCode` of queued or waiting work halted because its budget scope ran out. */
export const HALT_BUDGET_EXCEEDED = `${BUDGET_HALT_CODE_PREFIX}EXCEEDED`;

/** Statuses of work that has not started or is parked: what the kill switch and budgets halt here. */
const PENDING_STATUSES: readonly TaskStatus[] = ['queued', 'waiting'];

const runFenceScope = (runId: string): string => `run:${runId}`;

/** The root span of one run (claim, every step, final transition). */
const TASK_RUN_SPAN = 'task.run';

export const tasksKit: KitDefinition = {
  manifest: TASKS_KIT,
  contracts: {
    ports: [TASKS_CONTRACT, EXECUTOR_CONTRACT],
    points: TASKS_POINTS,
    events: [...TASKS_EVENTS, ...BUDGET_EVENTS],
  },
  create(handles) {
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
      finalCheckpoint?: RunCheckpoint
    ): Promise<TaskRecord> => {
      const store = handles.storeFor(ctx);
      const existing = await store.get<TaskRecord>('tasks', taskId);
      if (!existing) throw new Error(`Task "${taskId}" not found.`);
      if (!ALLOWED_TRANSITIONS[existing.data.status]?.includes(status)) {
        throw new Error(
          `Illegal task transition "${existing.data.status}" -> "${status}" for task "${taskId}".`
        );
      }
      const updated: TaskRecord = {
        ...existing.data,
        ...patch,
        status,
        updatedAt: ctx.nowIso(),
      };

      const writes: WriteOp[] = [
        {
          kind: 'put',
          collection: 'tasks',
          id: taskId,
          data: updated as unknown as Record<string, unknown>,
          expectedVersion: existing.version,
        },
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
        status,
        ...(updated.activeRunId !== undefined ? { runId: updated.activeRunId } : {}),
        haltCode: updated.haltCode,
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
      if (!taskDoc) throw new Error(`Task "${taskId}" not found.`);
      const task = taskDoc.data;

      if (TERMINAL_TASK_STATUSES.has(task.status)) {
        return task;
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
      // The run continues the task's session and captures no more than the task was created with,
      // whoever resumes it (a copy may lower capture, never raise it).
      const runCtx: RuntimeContext = {
        ...ctx,
        taskId: task.id,
        runId,
        ...(task.sessionId !== undefined ? { sessionId: task.sessionId } : {}),
        capture: narrowestCapture(ctx.capture, task.capture),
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
        // A task woken from a wait comes back `queued` with its run still open: resuming that run
        // makes it `running` again, in the same commit as the claim.
        const resumedFrom = task.status;
        if (resumedFrom !== 'running') {
          task = { ...task, status: 'running', updatedAt: nowIso };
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
                    payload: { taskId: task.id, runId, status: 'running' } satisfies TaskChangedPayload,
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
        const payload: TaskChangedPayload = { taskId: task.id, runId, status: 'running' };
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
      async createTask(ctx: RuntimeContext, input: CreateTaskInput): Promise<TaskRecord> {
        if (input.outputSchema !== undefined) {
          const issues = findUnsupportedJsonSchema(input.outputSchema);
          if (issues.length > 0) {
            throw new Error(`Task outputSchema cannot be enforced: ${issues.join(' ')}`);
          }
        }
        const nowIso = ctx.nowIso();
        const id = input.id ?? ctx.nextId('task');
        const task: TaskRecord = {
          id,
          tenantId: ctx.tenantId,
          status: 'queued',
          prompt: input.prompt,
          contextItems: input.contextItems ? [...input.contextItems] : [],
          goalId: input.goalId,
          ...(input.outputSchema !== undefined ? { outputSchema: structuredClone(input.outputSchema) } : {}),
          ...(ctx.sessionId !== undefined ? { sessionId: ctx.sessionId } : {}),
          ...(ctx.capture !== undefined && ctx.capture !== 'content' ? { capture: ctx.capture } : {}),
          createdAt: nowIso,
          updatedAt: nowIso,
        };

        const payload: TaskChangedPayload = { taskId: id, status: task.status };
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
        const sorted = [...docs].sort((a, b) => a.data.createdAt.localeCompare(b.data.createdAt));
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
        const updated: RunRecord = {
          ...existing.data,
          checkpoint: structuredClone(checkpoint),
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
        return applyTransition(ctx, taskId, status, patch);
      },

      async completeTask(ctx, taskId, payload: CompleteTaskPayload): Promise<CompleteTaskResult> {
        const store = handles.storeFor(ctx);
        const existingDoc = await store.get<TaskRecord>('tasks', taskId);
        if (!existingDoc) throw new Error(`Task "${taskId}" not found.`);
        const existing = existingDoc.data;
        // Checked before the guards run, so a task that cannot complete costs them nothing.
        if (!ALLOWED_TRANSITIONS[existing.status]?.includes('completed')) {
          throw new Error(
            `Illegal task transition "${existing.status}" -> "completed" for task "${taskId}".`
          );
        }

        const { output, structuredOutput } = payload;
        const evidenceIds = [...(payload.evidenceIds ?? [])];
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
        const completeInput: TaskCompleteInput = {
          taskId,
          goalId: existing.goalId,
          output,
          structuredOutput,
          evidenceIds,
        };
        const guardRes = await handles.runGuards(POINT_TASK_COMPLETE, ctx, completeInput);
        if (guardRes.decision !== 'allow') {
          return refuse(guardRes.code ?? 'COMPLETION_BLOCKED', guardRes.reason ?? 'Completion was not allowed.');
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
        // Authenticate the context before checking `inFlight` so a forged or swapped-tenant
        // context can never attach to another tenant's active execution.
        handles.storeFor(ctx);
        const key = keyOf(ctx.tenantId, taskId);
        const pending = inFlight.get(key);
        if (pending) return pending;
        const execution = executeRun(ctx, taskId).finally(() => inFlight.delete(key));
        inFlight.set(key, execution);
        return execution;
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
          if (inScope(doc.data)) await applyTransition(ctx, doc.id, 'halted', { haltCode, haltReason });
        }
      }
    };

    return {
      ports: { [TASKS_PORT]: tasksPort },
      events: {
        /** Wakes the waiting tasks the signal resolves; a repeated delivery finds them no longer waiting. */
        [EVENT_SIGNAL_RESOLVED]: async (ev, ctx) => {
          const signal = (ev.payload ?? {}) as Partial<SignalResolvedPayload>;
          if (typeof signal.kind !== 'string' || typeof signal.ref !== 'string') return;
          const store = handles.storeFor(ctx);
          const candidates =
            typeof signal.taskId === 'string'
              ? [await store.get<TaskRecord>('tasks', signal.taskId)].filter((d) => d !== undefined)
              : await store.query<TaskRecord>('tasks', { index: 'by_wait_ref', values: [signal.ref] });
          for (const doc of candidates) {
            const waitingFor = doc.data.waitingFor;
            if (doc.data.status !== 'waiting' || waitingFor?.kind !== signal.kind || waitingFor.ref !== signal.ref) continue;
            await applyTransition(ctx, doc.id, 'queued', {
              waitingFor: undefined,
              signal: { kind: signal.kind, ref: signal.ref, ...(signal.outcome !== undefined ? { outcome: signal.outcome } : {}) },
            });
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
            (task) => budgetScopeFor({ ...(task.goalId !== undefined ? { goalId: task.goalId } : {}), taskId: task.id }) === exceeded.scopeId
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
