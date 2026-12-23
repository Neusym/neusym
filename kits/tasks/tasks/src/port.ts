import { EXECUTOR_PORT } from '@neusym/contract-executor';
import { CODE_SECRETS_NOT_WARMED, REDACTOR_PORT, type RedactorPort } from '@neusym/contract-redactor';
import {
  CODE_COMPLETION_BLOCKED,
  CODE_EMPTY_OUTPUT,
  CODE_EVIDENCE_NOT_OBSERVED,
  CODE_OUTPUT_BLOCKED,
  CODE_OUTPUT_SCHEMA_INVALID,
  CODE_TASK_NOT_FOUND,
  COMPLETION_NEEDS_RECONCILIATION,
  EVENT_TASK_CHANGED,
  POINT_OUTPUT_RELEASE,
  POINT_TASK_COMPLETE,
  TERMINAL_TASK_STATUSES,
  type CompleteTaskPayload,
  type CompleteTaskResult,
  type CreateTaskInput,
  type ListTasksFilter,
  type OutputReleaseInput,
  type PruneTasksResult,
  type RunCheckpoint,
  type RunRecord,
  type TaskChangedPayload,
  type TaskCompleteInput,
  type TaskRecord,
  type TasksPort,
} from '@neusym/contract-tasks';
import {
  compareText,
  narrowestCapture,
  StoreError,
  validateJsonValue,
  type RuntimeContext,
  type WriteOp,
} from '@neusym/sdk';
import {
  ACTIVE_STATUSES,
  ALLOWED_TRANSITIONS,
  OUTPUT_FIELDS,
  SIGNAL_WAIT_RETRIES,
  TASK_STATUS_CHANGED,
  TASKS_KIT,
  TRANSITION_PATCH_FIELDS,
} from './constants.js';
import { isCasConflict, resolvePruneCutoff, retryOnCasConflict } from './helpers.js';
import { executeRun } from './runner.js';
import { resolveExternalSignal } from './signals.js';
import { applyTransition, claimFence, keepRefusedAnswer } from './transitions.js';
import type { TaskPatch, TasksRuntime } from './types.js';
import { checkedCreateInput } from './validation.js';

/** How many more warm-ups an output release gets when it was refused only for secrets not warmed. */
const MAX_RELEASE_REWARMS = 2;

export function createTasksPort(runtime: TasksRuntime): TasksPort {
  const { handles, inFlight } = runtime;
  const tasksPort: TasksPort = {
    async checkCreateTask(_ctx: RuntimeContext, input: CreateTaskInput): Promise<void> {
      checkedCreateInput(runtime, input);
    },

    async createTask(ctx: RuntimeContext, input: CreateTaskInput): Promise<TaskRecord> {
      const checked = checkedCreateInput(runtime, input);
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
      const agentDefName = input.agentDefName?.trim();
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
        ...(agentDefName !== undefined ? { agentDefName } : {}),
        ...(workerRole !== undefined ? { workerRole } : {}),
        ...(checked.priority !== undefined ? { priority: checked.priority } : {}),
        ...(checked.urgency !== undefined ? { urgency: checked.urgency } : {}),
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
      const fence = claimFence(runtime, ctx, runId);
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
      if (Object.hasOwn(patch, 'notBefore') && patch.notBefore !== undefined) {
        const at = patch.notBefore;
        if (status !== 'queued' || typeof at !== 'string' || !Number.isFinite(Date.parse(at))) {
          throw new Error(`Task "${taskId}": notBefore is an ISO-8601 time, given only when moving to "queued".`);
        }
        allowed.notBefore = new Date(Date.parse(at)).toISOString();
      }
      // A park races a signal's resolution on the wait document: a conflict re-reads and decides again.
      return status === 'waiting'
        ? retryOnCasConflict(() => applyTransition(runtime, ctx, taskId, status, allowed))
        : applyTransition(runtime, ctx, taskId, status, allowed);
    },

    async completeTask(ctx, taskId, payload: CompleteTaskPayload): Promise<CompleteTaskResult> {
      const store = handles.storeFor(ctx);
      const existingDoc = await store.get<TaskRecord>('tasks', taskId);
      if (!existingDoc) throw Object.assign(new Error(`Task "${taskId}" not found.`), { code: CODE_TASK_NOT_FOUND });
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
        return refuse(CODE_EMPTY_OUTPUT, 'A completion needs a non-empty output or a structured output.');
      }

      // 2. Structured output must match the task's schema, whichever executor or model produced it.
      if (existing.outputSchema) {
        const errors =
          structuredOutput === undefined
            ? ['$: no structured output was given.']
            : validateJsonValue(existing.outputSchema, structuredOutput);
        if (errors.length > 0) {
          return refuse(
            CODE_OUTPUT_SCHEMA_INVALID,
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
            CODE_EVIDENCE_NOT_OBSERVED,
            runDoc
              ? `Evidence ${unknown.map((id) => `"${id}"`).join(', ')} is not a successful observation of run "${runDoc.id}".`
              : `Evidence ${unknown.map((id) => `"${id}"`).join(', ')} cannot be verified because task "${taskId}" has no persisted run observations.`
          );
        }
      }

      // Pre-check the held fence before running guards so a superseded executor cannot trigger
      // Phase 2 guard commits before `applyTransition` rejects it with `FENCE_STALE`.
      if (runId) {
        const heldFence = claimFence(runtime, ctx, runId);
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
      const secrets = handles.getPort<RedactorPort>(REDACTOR_PORT);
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
      let release = await handles.runGuards(POINT_OUTPUT_RELEASE, ctx, releaseInput);
      // "Secrets not warmed" says nothing about the output: another process changed the tenant's
      // credential refs between the warm-up above and the guard's check. Warm up again and check
      // again, a bounded number of times, before blocking the output for good (by then the step's
      // own tool calls may have run, so a refusal here costs the whole step). A refused release
      // committed nothing, so running the guards again is safe.
      for (
        let rewarm = 1;
        release.decision === 'deny' && release.code === CODE_SECRETS_NOT_WARMED && secrets?.warmTenant && rewarm <= MAX_RELEASE_REWARMS;
        rewarm++
      ) {
        await secrets.warmTenant(ctx);
        release = await handles.runGuards(POINT_OUTPUT_RELEASE, ctx, releaseInput);
      }
      if (release.decision !== 'allow') {
        const code = release.code ?? CODE_OUTPUT_BLOCKED;
        // The candidate is not persisted anywhere: the final checkpoint is dropped with it.
        const blocked = await applyTransition(runtime, ctx, taskId, 'blocked_output', {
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
        const code = guardRes.code ?? CODE_COMPLETION_BLOCKED;
        const reason = guardRes.reason ?? 'Completion was not allowed.';
        if (code === COMPLETION_NEEDS_RECONCILIATION && existing.status === 'running') {
          const reconciling = await applyTransition(runtime, ctx, taskId, 'reconciling', {
            haltCode: code,
            haltReason: reason,
          });
          return { completed: false, task: reconciling, code, reason };
        }
        // The release guards passed this answer, so people may read it even though it closes nothing.
        const kept = await retryOnCasConflict(() =>
          keepRefusedAnswer(runtime, ctx, taskId, {
            ...(hasText ? { output } : {}),
            ...(structuredOutput !== undefined ? { structuredOutput } : {}),
            code,
            reason,
            at: ctx.nowIso(),
          })
        );
        return { completed: false, task: kept, code, reason };
      }

      const completedTask = await applyTransition(
        runtime,
        ctx,
        taskId,
        'completed',
        { output, structuredOutput, evidenceIds },
        payload.finalCheckpoint
      );
      return { completed: true, task: completedTask };
    },

    registerExecutor(fn) {
      if (runtime.registeredExecutor) {
        throw new Error('A task executor is already registered with tasks@1.');
      }
      if (handles.getPort(EXECUTOR_PORT)) {
        throw new Error(`A task executor is already registered: a loaded kit provides ${EXECUTOR_PORT}.`);
      }
      runtime.registeredExecutor = fn;
    },

    async runTask(ctx, taskId): Promise<TaskRecord> {
      // Authenticate the context before checking `inFlight` so a forged, swapped-tenant, or
      // different-actor context can never attach to another caller's active execution.
      handles.storeFor(ctx);
      const key = `${ctx.tenantId}\u0000${ctx.actorId ?? ''}\u0000${ctx.mode ?? 'live'}\u0000${taskId}`;
      const pending = inFlight.get(key);
      if (pending) return pending;
      const execution = executeRun(runtime, ctx, taskId).finally(() => inFlight.delete(key));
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

    resolveExternalSignal(ctx, input) {
      // Read before anything is awaited, while the kernel's frame for this call is current.
      return resolveExternalSignal(runtime, ctx, input, handles.callerKitId());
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
                runtime,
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
      const limit =
        filter.limit !== undefined && Number.isInteger(filter.limit) && filter.limit > 0
          ? Math.min(filter.limit, 200)
          : 50;
      // Read the most selective index newest-first, a page at a time from the keyset cursor, and stop
      // once `limit` tasks match: a call costs about one page, not a scan of the tenant's tasks.
      const index =
        filter.status !== undefined
          ? { index: 'by_status', values: [filter.status] as const }
          : filter.goalId !== undefined
            ? { index: 'by_goal', values: [filter.goalId] as const }
            : { index: 'by_tenant', values: [ctx.tenantId] as const };
      const pageSize = Math.min(200, limit * 2);
      const items: TaskRecord[] = [];
      let cursor = filter.afterId;
      for (;;) {
        const docs = await store.query<TaskRecord>('tasks', {
          index: index.index,
          values: index.values,
          order: 'desc',
          limit: pageSize,
          ...(cursor !== undefined ? { afterId: cursor } : {}),
        });
        for (const doc of docs) {
          const t = doc.data;
          if (filter.status !== undefined && t.status !== filter.status) continue;
          if (!filter.includeTrials && t.evalTrial !== undefined) continue;
          if (!filter.includeShadow && t.mode !== undefined && t.mode !== 'live') continue;
          if (filter.goalId !== undefined && t.goalId !== filter.goalId) continue;
          if (filter.workerRole !== undefined && t.workerRole !== filter.workerRole) continue;
          if (filter.actorId !== undefined && t.actorId !== filter.actorId) continue;
          items.push(t);
          if (items.length >= limit) return items;
        }
        if (docs.length < pageSize) return items;
        cursor = docs[docs.length - 1]!.id;
      }
    },
  };
  return tasksPort;
}
