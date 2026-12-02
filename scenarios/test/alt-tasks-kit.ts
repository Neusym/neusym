/**
 * An independent `tasks@1` implementation used to prove that `tasks` can be swapped out. It shares
 * no code with `@neusym/kit-tasks`: only the port contract, the persisted record shapes and the
 * collection names (so it can take over a store the original kit wrote). It must pass the same
 * `buildTasksContractCases` suite and run the same acceptance flows.
 */
import { EXECUTOR_CONTRACT, EXECUTOR_PORT, type ExecutorPort } from '@neusym/contract-executor';
import {
  CODE_INVALID_PROCEDURE_INPUT,
  CODE_INVALID_TASK_INPUT,
  CODE_INVALID_WORKER_ROLE,
  type CompleteTaskResult,
  EVENT_TASK_CHANGED,
  isAllowedTaskTransition,
  isTerminalTaskStatus,
  MAX_PROCEDURE_INPUT_BYTES,
  type OutputReleaseInput,
  POINT_OUTPUT_RELEASE,
  POINT_TASK_COMPLETE,
  type RunCheckpoint,
  type RunRecord,
  type TaskChangedPayload,
  type TaskCompleteInput,
  type TaskExecutorFn,
  type TaskRecord,
  TASK_STATUSES,
  TASKS_CONTRACT,
  TASKS_EVENTS,
  TASKS_POINTS,
  TASKS_PORT,
  type CreateTaskInput,
  type ListTasksFilter,
  type TasksPort,
  type TaskStatus,
  WORKER_ROLE_RE,
} from '@neusym/contract-tasks';
import {
  EMPTY_CONFIG_SCHEMA,
  findUnsupportedJsonSchema,
  stableJson,
  StoreError,
  validateJsonValue,
  type FenceCheck,
  type KitDefinition,
  type RuntimeContext,
  type TenantStoreView,
  type WriteOp,
} from '@neusym/sdk';

/**
 * contract review #21: the moves come from the contract's own table, so this second provider
 * implements the same state machine as the reference one.
 */
function assertEdge(taskId: string, from: TaskStatus, to: TaskStatus): void {
  if (!isAllowedTaskTransition(from, to)) {
    throw new Error(`Illegal task transition "${from}" -> "${to}" for task "${taskId}".`);
  }
}

const put = (collection: string, id: string, data: object, expectedVersion: number): WriteOp => ({
  kind: 'put',
  collection,
  id,
  data: data as Record<string, unknown>,
  expectedVersion,
});

interface Lease {
  readonly runId: string;
  readonly fence: FenceCheck;
}

export const altTasksKit: KitDefinition = {
  manifest: {
    id: 'alt-tasks',
    version: '0.1.0',
    needs: { minLevel: 'review' },
    provides: [TASKS_PORT],
    requires: [],
    optional: [EXECUTOR_PORT],
    owns: ['task', 'run'],
    collections: [
      {
        name: 'tasks',
        indexes: [
          { name: 'by_status', fields: ['status'] },
          { name: 'by_wait_ref', fields: ['waitingFor.ref'] },
        ],
      },
      { name: 'runs', indexes: [{ name: 'by_task', fields: ['taskId'] }] },
    ],
    runs: [POINT_TASK_COMPLETE, POINT_OUTPUT_RELEASE],
    contributes: [],
    events: { publishes: [EVENT_TASK_CHANGED], listens: [] },
    configSchema: EMPTY_CONFIG_SCHEMA,
  },
  contracts: {
    ports: [TASKS_CONTRACT, EXECUTOR_CONTRACT],
    points: TASKS_POINTS,
    events: TASKS_EVENTS,
  },
  create(handles) {
    let fallbackExecutor: TaskExecutorFn | undefined;
    const leases = new Map<string, Lease>();
    const running = new Map<string, Promise<TaskRecord>>();
    const leaseKey = (ctx: RuntimeContext, runId: string): string => JSON.stringify([ctx.tenantId, runId]);

    const changed = (ctx: RuntimeContext, payload: TaskChangedPayload) => ({
      type: EVENT_TASK_CHANGED,
      source: 'alt-tasks',
      traceId: ctx.traceId,
      payload,
    });

    const loadTask = async (store: TenantStoreView, taskId: string) => {
      const doc = await store.get<TaskRecord>('tasks', taskId);
      if (!doc) throw new Error(`Task "${taskId}" not found.`);
      return doc;
    };

    /** Moves a task; a terminal move closes its running run (fenced) in the same commit. */
    const move = async (
      ctx: RuntimeContext,
      taskId: string,
      to: TaskStatus,
      fields: Partial<TaskRecord>,
      finalCheckpoint?: RunCheckpoint
    ): Promise<TaskRecord> => {
      const store = handles.storeFor(ctx);
      const doc = await loadTask(store, taskId);
      assertEdge(taskId, doc.data.status, to);
      const next: TaskRecord = { ...doc.data, ...fields, status: to, updatedAt: ctx.nowIso() };
      const writes = [put('tasks', taskId, next, doc.version)];
      const runId = next.activeRunId;
      let fence = runId ? leases.get(leaseKey(ctx, runId))?.fence : undefined;
      if (runId && isTerminalTaskStatus(to)) {
        const runDoc = await store.get<RunRecord>('runs', runId);
        if (runDoc?.data.status === 'running') {
          fence ??= { scope: `run:${runId}`, epoch: await store.acquireFence(`run:${runId}`) };
          const closed: RunRecord = {
            ...runDoc.data,
            status: to === 'completed' ? 'completed' : to === 'failed' ? 'failed' : 'halted',
            checkpoint: finalCheckpoint
              ? {
                  ...structuredClone(finalCheckpoint),
                  tainted: runDoc.data.checkpoint.tainted || finalCheckpoint.tainted,
                  observations: structuredClone(runDoc.data.checkpoint.observations ?? []),
                }
              : runDoc.data.checkpoint,
            updatedAt: ctx.nowIso(),
          };
          writes.push(put('runs', runId, closed, runDoc.version));
        }
      }
      await store.commit({
        writes,
        events: [changed(ctx, { taskId, status: to, haltCode: next.haltCode })],
        ...(fence ? { fence } : {}),
      });
      return next;
    };

    const start = async (ctx: RuntimeContext, taskId: string): Promise<TaskRecord> => {
      const portExecutor = handles.getPort<ExecutorPort>(EXECUTOR_PORT);
      const execute: TaskExecutorFn | undefined = portExecutor
        ? (c, t, r) => portExecutor.executeTask(c, t, r)
        : fallbackExecutor;
      if (!execute) throw new Error('alt-tasks: no executor available.');

      const store = handles.storeFor(ctx);
      const taskDoc = await loadTask(store, taskId);
      if (isTerminalTaskStatus(taskDoc.data.status)) return taskDoc.data;

      const current = taskDoc.data.activeRunId
        ? await store.get<RunRecord>('runs', taskDoc.data.activeRunId)
        : undefined;
      const resumable = current?.data.status === 'running' ? current : undefined;
      const runId = resumable?.data.id ?? ctx.nextId('run');
      const fence: FenceCheck = { scope: `run:${runId}`, epoch: await store.acquireFence(`run:${runId}`) };
      const now = ctx.nowIso();

      let task = taskDoc.data;
      let run: RunRecord;
      if (resumable) {
        run = { ...resumable.data, claimEpoch: fence.epoch, updatedAt: now };
        await store.commit({ writes: [put('runs', runId, run, resumable.version)], fence });
      } else {
        run = {
          id: runId,
          taskId,
          tenantId: ctx.tenantId,
          status: 'running',
          checkpoint: { step: 0, tainted: false, observations: [] },
          claimEpoch: fence.epoch,
          createdAt: now,
          updatedAt: now,
        };
        task = { ...task, status: 'running', activeRunId: runId, updatedAt: now };
        await store.commit({
          writes: [put('runs', runId, run, 0), put('tasks', taskId, task, taskDoc.version)],
          events: [changed(ctx, { taskId, runId, status: 'running' })],
          fence,
        });
      }

      const key = leaseKey(ctx, runId);
      const lease: Lease = { runId, fence };
      leases.set(key, lease);
      try {
        return await execute({ ...ctx, taskId, runId }, task, run);
      } finally {
        if (leases.get(key) === lease) leases.delete(key);
      }
    };

    const checkInput = (input: CreateTaskInput): Readonly<Record<string, unknown>> | undefined => {
      if (input.outputSchema !== undefined) {
        const problems = findUnsupportedJsonSchema(input.outputSchema);
        if (problems.length) throw Object.assign(new Error(`alt-tasks: outputSchema not enforceable: ${problems.join(' ')}`), { code: CODE_INVALID_TASK_INPUT });
      }
      if (input.workerRole !== undefined) {
        if (typeof input.workerRole !== 'string' || !WORKER_ROLE_RE.test(input.workerRole)) {
          throw Object.assign(
            new Error(`alt-tasks: invalid workerRole ${JSON.stringify(input.workerRole)}.`),
            { code: CODE_INVALID_WORKER_ROLE }
          );
        }
      }
      let procedureInput: Readonly<Record<string, unknown>> | undefined;
      if (input.procedureInput !== undefined) {
        if (input.procedureInput === null || typeof input.procedureInput !== 'object' || Array.isArray(input.procedureInput)) {
          throw Object.assign(new Error('alt-tasks: procedureInput must be a plain object.'), { code: CODE_INVALID_PROCEDURE_INPUT });
        }
        const serialized = stableJson(input.procedureInput);
        if (new TextEncoder().encode(serialized).byteLength > MAX_PROCEDURE_INPUT_BYTES) {
          throw Object.assign(new Error(`alt-tasks: procedureInput exceeds ${MAX_PROCEDURE_INPUT_BYTES} bytes.`), { code: CODE_INVALID_PROCEDURE_INPUT });
        }
        procedureInput = JSON.parse(serialized) as Readonly<Record<string, unknown>>;
      }
      return procedureInput;
    };

    const port: TasksPort = {
      async checkCreateTask(_ctx, input) {
        checkInput(input);
      },
      async createTask(ctx, input) {
        const procedureInput = checkInput(input);
        const now = ctx.nowIso();
        const task: TaskRecord = {
          id: input.id ?? ctx.nextId('task'),
          tenantId: ctx.tenantId,
          status: 'queued',
          prompt: input.prompt,
          contextItems: [...(input.contextItems ?? [])],
          goalId: input.goalId,
          ...(input.workerRole !== undefined ? { workerRole: input.workerRole } : {}),
          ...(procedureInput !== undefined ? { procedureInput } : {}),
          ...(input.evalTrial !== undefined ? { evalTrial: input.evalTrial } : {}),
          ...(ctx.mode !== undefined && ctx.mode !== 'live' ? { mode: ctx.mode } : {}),
          ...(ctx.actorId !== undefined ? { actorId: ctx.actorId } : {}),
          outputSchema: input.outputSchema,
          createdAt: now,
          updatedAt: now,
        };
        await handles.storeFor(ctx).commit({
          writes: [put('tasks', task.id, task, 0)],
          events: [
            changed(ctx, {
              taskId: task.id,
              status: 'queued',
              ...(task.workerRole !== undefined ? { workerRole: task.workerRole } : {}),
            }),
          ],
        });
        return task;
      },

      async getTask(ctx, taskId) {
        return (await handles.storeFor(ctx).get<TaskRecord>('tasks', taskId))?.data;
      },

      async getRun(ctx, runId) {
        return (await handles.storeFor(ctx).get<RunRecord>('runs', runId))?.data;
      },

      async getLatestRunForTask(ctx, taskId) {
        const runs = await handles.storeFor(ctx).query<RunRecord>('runs', { index: 'by_task', values: [taskId] });
        return runs.map((d) => d.data).reduce<RunRecord | undefined>(
          (latest, r) => (!latest || r.createdAt >= latest.createdAt ? r : latest),
          undefined
        );
      },

      async saveCheckpoint(ctx, runId, checkpoint) {
        const store = handles.storeFor(ctx);
        const lease = leases.get(leaseKey(ctx, runId));
        if (!lease) throw new Error(`alt-tasks: run "${runId}" is not executing here.`);
        const doc = await store.get<RunRecord>('runs', runId);
        if (!doc || doc.data.status !== 'running') throw new Error(`alt-tasks: run "${runId}" is not running.`);
        const next: RunRecord = { ...doc.data, checkpoint: structuredClone(checkpoint), updatedAt: ctx.nowIso() };
        await store.commit({ writes: [put('runs', runId, next, doc.version)], fence: lease.fence });
        return next;
      },

      async transitionTask(ctx, taskId, status, patch = {}) {
        if (status === 'completed') throw new Error('alt-tasks: use completeTask to complete a task.');
        for (const field of ['output', 'structuredOutput', 'evidenceIds']) {
          if (field in patch) throw new Error(`alt-tasks: ${field} (output) is stored only by completeTask.`);
        }
        return move(ctx, taskId, status, patch);
      },

      async completeTask(ctx, taskId, payload): Promise<CompleteTaskResult> {
        const store = handles.storeFor(ctx);
        const { data: task } = await loadTask(store, taskId);
        assertEdge(taskId, task.status, 'completed');
        const no = (code: string, reason: string): CompleteTaskResult => ({ completed: false, task, code, reason });

        const text = payload.output?.trim() ?? '';
        if (!text && payload.structuredOutput === undefined) return no('EMPTY_OUTPUT', 'Nothing to complete with.');
        if (task.outputSchema) {
          const problems =
            payload.structuredOutput === undefined
              ? ['missing structured output']
              : validateJsonValue(task.outputSchema, payload.structuredOutput);
          if (problems.length) return no('OUTPUT_SCHEMA_INVALID', problems.join(' '));
        }

        const run = task.activeRunId ? (await store.get<RunRecord>('runs', task.activeRunId))?.data : undefined;
        const evidenceIds = [...new Set(payload.evidenceIds ?? [])];
        if (evidenceIds.length) {
          const seen = run?.checkpoint.observations ?? [];
          if (!evidenceIds.every((id) => seen.some((o) => o.id === id && o.status === 'ok'))) {
            return no('EVIDENCE_NOT_OBSERVED', 'Evidence must be a successful observation persisted on this run.');
          }
        }

        if (run) {
          const lease = leases.get(leaseKey(ctx, run.id));
          if (lease) {
            const currentEpoch = await store.getFenceEpoch(lease.fence.scope);
            if (currentEpoch !== lease.fence.epoch) {
              throw new StoreError(
                'FENCE_STALE',
                `Stale fence epoch for scope "${lease.fence.scope}": expected ${currentEpoch}, got ${lease.fence.epoch}.`,
                { scope: lease.fence.scope, expectedEpoch: currentEpoch, providedEpoch: lease.fence.epoch }
              );
            }
          }
        }

        const release: OutputReleaseInput = {
          taskId,
          runId: run?.id,
          text: payload.output ?? '',
          structured: payload.structuredOutput,
          tainted: Boolean(run?.checkpoint.tainted || payload.finalCheckpoint?.tainted),
        };
        const released = await handles.runGuards(POINT_OUTPUT_RELEASE, ctx, release);
        if (released.decision !== 'allow') {
          const code = released.code ?? 'OUTPUT_BLOCKED';
          const blocked = await move(ctx, taskId, 'blocked_output', { haltCode: code, haltReason: released.reason });
          return { completed: false, task: blocked, code, reason: released.reason };
        }

        const verdict: TaskCompleteInput = {
          taskId,
          goalId: task.goalId,
          output: payload.output,
          structuredOutput: payload.structuredOutput,
          evidenceIds,
        };
        const allowed = await handles.runGuards(POINT_TASK_COMPLETE, ctx, verdict);
        if (allowed.decision !== 'allow') return no(allowed.code ?? 'COMPLETION_BLOCKED', allowed.reason ?? 'Denied.');

        const done = await move(
          ctx,
          taskId,
          'completed',
          { output: payload.output, structuredOutput: payload.structuredOutput, evidenceIds: [...evidenceIds] },
          payload.finalCheckpoint
        );
        return { completed: true, task: done };
      },

      registerExecutor(fn) {
        if (fallbackExecutor || handles.getPort(EXECUTOR_PORT)) {
          throw new Error('alt-tasks: an executor is already registered.');
        }
        fallbackExecutor = fn;
      },

      async runTask(ctx, taskId) {
        handles.storeFor(ctx);
        const key = JSON.stringify([ctx.tenantId, taskId]);
        let pending = running.get(key);
        if (!pending) {
          pending = start(ctx, taskId).finally(() => running.delete(key));
          running.set(key, pending);
        }
        return pending;
      },

      async listTasks(ctx, filter: ListTasksFilter = {}) {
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
            if (!filter.includeShadow && t.mode !== undefined && t.mode !== 'live') continue;
            if (filter.goalId !== undefined && t.goalId !== filter.goalId) continue;
            if (filter.workerRole !== undefined && t.workerRole !== filter.workerRole) continue;
            if (filter.actorId !== undefined && t.actorId !== filter.actorId) continue;
            if (filter.afterId !== undefined && t.id >= filter.afterId) continue;
            items.push(t);
          }
        }
        items.sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
        return items.slice(0, limit);
      },
    };

    return { ports: { [TASKS_PORT]: port } };
  },
};
