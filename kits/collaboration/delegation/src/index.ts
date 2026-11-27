import { BUDGET_CONTRACT, BUDGET_PORT, budgetScopeFor, type BudgetPort } from '@nsym/contract-budget';
import {
  CODE_DELEGATION_NOT_OWNED,
  DELEGATION_AWAIT_TOOL,
  DELEGATION_BARRIER_WAIT_KIND,
  DELEGATION_CONTRACT,
  DELEGATION_DELEGATE_TOOL,
  DELEGATION_EVENTS,
  DELEGATION_POINTS,
  DELEGATION_PORT,
  DELEGATION_SIGNAL_KIND,
  DELEGATION_START_MANY_TOOL,
  DELEGATION_START_TOOL,
  DISPUTE_SIGNAL_KIND,
  EVENT_DELEGATION_BARRIER_TIMED_OUT,
  EVENT_DELEGATION_DISPUTE_OPENED,
  HALT_SIBLING_RESOLVED,
  POINT_DELEGATION_SPAWN,
  type DelegationBarrierOutcome,
  type DelegationBarrierRecord,
  type DelegationBarrierTimedOutPayload,
  type DelegationBatchRecord,
  type DelegationDisputeOpenedPayload,
  type DelegationPort,
  type DelegationPosition,
  type DelegationRecord,
  type DelegationSpawnInput,
  type DelegationStatus,
  type DisputeRecord,
  type DisputeStatus,
  type ListDelegationsOptions,
  type RaiseDisputeInput,
  type ResolveDisputeInput,
  type SpawnBatchInput,
  type SpawnDelegationInput,
  type SpawnDelegationResult,
} from '@nsym/contract-delegation';
import {
  SCHEDULER_CONTRACT,
  SCHEDULER_PORT,
  TIMER_SIGNAL_KIND,
  type SchedulerPort,
} from '@nsym/contract-scheduler';
import {
  EVENT_SIGNAL_RESOLVED,
  EVENT_TASK_CHANGED,
  TASKS_CONTRACT,
  TASKS_EVENTS,
  TASKS_PORT,
  isTaskCreateRefusal,
  isTerminalTaskStatus,
  type CreateTaskInput,
  type SignalResolvedPayload,
  type TaskChangedPayload,
  type TaskRecord,
  type TasksPort,
} from '@nsym/contract-tasks';
import { TOOLS_CONTRACT, TOOLS_PORT, type ToolsPort } from '@nsym/contract-tools';
import {
  compareText,
  stableHash,
  StoreError,
  type EventInput,
  type KitDefinition,
  type KitManifest,
  type RuntimeContext,
  type WriteOp,
} from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const DELEGATION_KIT: KitManifest = kitJson as KitManifest;

const DELEGATIONS_COLLECTION = 'delegation_records' as const;
const DISPUTES_COLLECTION = 'delegation_disputes' as const;
const BATCHES_COLLECTION = 'delegation_batches' as const;
const BARRIERS_COLLECTION = 'delegation_barriers' as const;
const DISPUTE_TIMER_PREFIX = 'dispute:' as const;
const MAX_CAS_RETRIES = 24;
const SIGNAL_WAITING = 'waiting' as const;

async function casRetryDelay(attempt: number, seed: string): Promise<void> {
  const capMs = Math.min(150, 25 * Math.pow(1.5, Math.min(attempt, 6)));
  const bucket = parseInt(stableHash([seed, attempt]).slice(0, 8), 16) / 0x1_0000_0000;
  const delayMs = 2 + Math.floor(bucket * Math.max(1, capMs - 1));
  await new Promise<void>((resolve) => {
    setTimeout(resolve, delayMs);
  });
}

type BatchItem = Omit<SpawnDelegationInput, 'parentTaskId' | 'batchKey'>;

function codedError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function isCasConflict(err: unknown): boolean {
  if (err instanceof StoreError && err.code === 'CAS_CONFLICT') return true;
  return (err as { code?: unknown } | null)?.code === 'CAS_CONFLICT';
}

function requireNonEmptyString(value: unknown, field: string, code = 'INVALID_DELEGATION_INPUT'): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw codedError(code, `Field "${field}" must be a non-empty string.`);
  }
  return value.trim();
}

function stripEphemeralForHash(item: BatchItem): Record<string, unknown> {
  const { callId: _c, parentRunId: _r, ...stableFields } = item;
  return stableFields;
}

function evaluateBarrier(
  mode: 'all' | 'any',
  delegations: readonly DelegationRecord[]
): DelegationBarrierOutcome | undefined {
  if (mode === 'all') {
    return delegations.every((d) => d.status !== 'active') ? 'all_settled' : undefined;
  }
  if (delegations.some((d) => d.status === 'completed')) {
    return 'first_completed';
  }
  if (delegations.every((d) => d.status !== 'active')) {
    return 'none_completed';
  }
  return undefined;
}

function validateBatchItem(raw: unknown, index: number): BatchItem {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw codedError('INVALID_DELEGATION_BATCH', `Batch item at index ${index} must be an object.`);
  }
  const obj = raw as Record<string, unknown>;
  const prompt = requireNonEmptyString(obj.prompt, `items[${index}].prompt`, 'INVALID_DELEGATION_BATCH');
  if (obj.assignee !== undefined && (typeof obj.assignee !== 'string' || obj.assignee.trim().length === 0)) {
    throw codedError('INVALID_DELEGATION_BATCH', `items[${index}].assignee must be a non-empty string.`);
  }
  if (obj.arbiterId !== undefined && (typeof obj.arbiterId !== 'string' || obj.arbiterId.trim().length === 0)) {
    throw codedError('INVALID_DELEGATION_BATCH', `items[${index}].arbiterId must be a non-empty string.`);
  }
  if (obj.agentDefId !== undefined && (typeof obj.agentDefId !== 'string' || obj.agentDefId.trim().length === 0)) {
    throw codedError('INVALID_DELEGATION_BATCH', `items[${index}].agentDefId must be a non-empty string.`);
  }
  if (obj.workerRole !== undefined && (typeof obj.workerRole !== 'string' || obj.workerRole.trim().length === 0)) {
    throw codedError('INVALID_DELEGATION_BATCH', `items[${index}].workerRole must be a non-empty string.`);
  }
  if (
    obj.procedureInput !== undefined &&
    (obj.procedureInput === null || typeof obj.procedureInput !== 'object' || Array.isArray(obj.procedureInput))
  ) {
    throw codedError('INVALID_DELEGATION_BATCH', `items[${index}].procedureInput must be a plain object.`);
  }
  return {
    prompt,
    ...(obj.contextItems !== undefined ? { contextItems: obj.contextItems as BatchItem['contextItems'] } : {}),
    ...(typeof obj.assignee === 'string' ? { assignee: obj.assignee.trim() } : {}),
    ...(typeof obj.arbiterId === 'string' ? { arbiterId: obj.arbiterId.trim() } : {}),
    ...(obj.outputSchema !== undefined ? { outputSchema: obj.outputSchema as BatchItem['outputSchema'] } : {}),
    ...(typeof obj.parentRunId === 'string' ? { parentRunId: obj.parentRunId } : {}),
    ...(typeof obj.callId === 'string' ? { callId: obj.callId } : {}),
    ...(typeof obj.agentDefId === 'string' ? { agentDefId: obj.agentDefId.trim() } : {}),
    ...(typeof obj.workerRole === 'string' ? { workerRole: obj.workerRole.trim() } : {}),
    ...(obj.procedureInput !== undefined
      ? { procedureInput: obj.procedureInput as Readonly<Record<string, unknown>> }
      : {}),
  };
}

export const delegationKit: KitDefinition = {
  manifest: DELEGATION_KIT,
  contracts: {
    ports: [DELEGATION_CONTRACT, TASKS_CONTRACT, BUDGET_CONTRACT, TOOLS_CONTRACT, SCHEDULER_CONTRACT],
    points: DELEGATION_POINTS,
    events: [...TASKS_EVENTS, ...DELEGATION_EVENTS],
  },
  create(handles, config) {
    const tasks = handles.requirePort<TasksPort>(TASKS_PORT);
    handles.requirePort<BudgetPort>(BUDGET_PORT);
    const maxDepth = typeof config.maxDepth === 'number' ? config.maxDepth : 2;
    const maxBatchSize = typeof config.maxBatchSize === 'number' ? config.maxBatchSize : 8;
    const defaultArbiterId =
      typeof config.defaultArbiterId === 'string' && config.defaultArbiterId.trim().length > 0
        ? config.defaultArbiterId.trim()
        : undefined;

    /** Best-effort halt of a non-terminal sibling task when an `any` barrier resolves first_completed. */
    const haltSiblingBestEffort = async (ctx: RuntimeContext, childTaskId: string): Promise<void> => {
      try {
        const cur = await tasks.getTask(ctx, childTaskId);
        if (!cur || isTerminalTaskStatus(cur.status)) return;
        await tasks.transitionTask(ctx, childTaskId, 'halted', {
          haltCode: HALT_SIBLING_RESOLVED,
          haltReason: 'A sibling delegation in the same any-barrier completed first.',
        });
      } catch {
        // Tolerate races: sibling may have transitioned to a terminal state concurrently.
      }
    };

    /** The `createTask` input for one batch item (the pre-write check and Phase B use the same one). */
    const childCreateInput = (
      ctx: RuntimeContext,
      parentTask: TaskRecord,
      item: BatchItem,
      childTaskId: string,
      inheritedScopeId: string,
      parentTainted: boolean
    ): CreateTaskInput => {
      const childContextItems = [...(item.contextItems ?? [])];
      if (parentTainted) {
        childContextItems.push({
          id: `delegation-taint:${parentTask.id}`,
          source: 'delegation:parent',
          tenantId: ctx.tenantId,
          kind: 'delegation_taint',
          content: 'Parent task context was tainted.',
          tainted: true,
        });
      }
      return {
        id: childTaskId,
        prompt: item.prompt,
        ...(childContextItems.length > 0 ? { contextItems: childContextItems } : {}),
        ...(parentTask.goalId !== undefined ? { goalId: parentTask.goalId } : {}),
        scopeId: inheritedScopeId,
        ...(item.outputSchema !== undefined ? { outputSchema: item.outputSchema } : {}),
        ...(item.agentDefId !== undefined ? { agentDefId: item.agentDefId } : {}),
        ...(item.workerRole !== undefined ? { workerRole: item.workerRole } : {}),
        ...(item.procedureInput !== undefined ? { procedureInput: item.procedureInput } : {}),
        ...(parentTask.evalTrial !== undefined ? { evalTrial: parentTask.evalTrial } : {}),
      };
    };

    /**
     * Completes Phase B of a `dispatching` batch: creates any missing child tasks with their fixed
     * deterministic ids and flips the batch record to `dispatched` (dropping stored `items`).
     */
    const finishBatch = async (
      ctx: RuntimeContext,
      initialBatch: DelegationBatchRecord,
      knownParent?: TaskRecord
    ): Promise<{ readonly batch: DelegationBatchRecord; readonly childTasks: readonly TaskRecord[] }> => {
      const store = handles.storeFor(ctx);
      let batch = initialBatch;
      const childTasks: TaskRecord[] = [];

      if (batch.status === 'dispatching') {
        const parentTask = knownParent ?? (await tasks.getTask(ctx, batch.parentTaskId));
        if (!parentTask) {
          throw codedError('PARENT_TASK_NOT_FOUND', `Parent task "${batch.parentTaskId}" not found.`);
        }
        const inheritedScopeId = budgetScopeFor({
          goalId: parentTask.goalId,
          scopeId: parentTask.scopeId,
          taskId: parentTask.id,
        })!;
        const parentRun = await tasks.getLatestRunForTask(ctx, parentTask.id);
        const parentTainted = parentRun?.checkpoint.tainted === true;

        const items = batch.items ?? [];
        for (let i = 0; i < batch.childTaskIds.length; i++) {
          const childTaskId = batch.childTaskIds[i]!;
          const item = items[i];
          if (item) {
            try {
              const created = await tasks.createTask(
                ctx,
                childCreateInput(ctx, parentTask, item, childTaskId, inheritedScopeId, parentTainted)
              );
              childTasks.push(created);
            } catch (err) {
              if (isTaskCreateRefusal(err)) {
                // The item itself is refused (checked before the batch was written since, but a batch
                // written earlier, or by a workspace configured differently, can still hold one).
                // Retrying fails the same way, and every later delegation call of this parent finishes
                // this batch first: fail the item's delegation instead, so the batch can complete.
                await finalizeChildDelegations(ctx, childTaskId, undefined, { code: err.code, reason: err.message });
                continue;
              }
              if (!isCasConflict(err)) throw err;
              const existingChild = await tasks.getTask(ctx, childTaskId);
              if (existingChild) childTasks.push(existingChild);
            }
          } else {
            const existingChild = await tasks.getTask(ctx, childTaskId);
            if (existingChild) childTasks.push(existingChild);
          }
        }

        for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
          const freshDoc = await store.get<DelegationBatchRecord>(BATCHES_COLLECTION, batch.id);
          if (!freshDoc) break;
          if (freshDoc.data.status === 'dispatched') {
            batch = freshDoc.data;
            break;
          }
          const { items: _dropItems, ...rest } = freshDoc.data;
          const dispatched: DelegationBatchRecord = { ...rest, status: 'dispatched' };
          try {
            await store.commit({
              writes: [
                {
                  kind: 'put',
                  collection: BATCHES_COLLECTION,
                  id: dispatched.id,
                  data: dispatched as unknown as Record<string, unknown>,
                  expectedVersion: freshDoc.version,
                },
              ],
            });
            batch = dispatched;
            break;
          } catch (err) {
            if (!isCasConflict(err) || attempt + 1 >= MAX_CAS_RETRIES) throw err;
            await casRetryDelay(attempt, `${ctx.runId ?? ctx.taskId ?? ctx.traceId}`);
          }
        }
      } else {
        for (const childTaskId of batch.childTaskIds) {
          const existingChild = await tasks.getTask(ctx, childTaskId);
          if (existingChild) childTasks.push(existingChild);
        }
      }

      return { batch, childTasks };
    };

    /** Finishes any `dispatching` batches left behind by a prior crash for `parentTaskId`. */
    const finishDispatchingBatchesForParent = async (
      ctx: RuntimeContext,
      parentTaskId: string,
      knownParent?: TaskRecord
    ): Promise<void> => {
      const store = handles.storeFor(ctx);
      const docs = await store.query<DelegationBatchRecord>(BATCHES_COLLECTION, {
        index: 'by_parent',
        values: [parentTaskId],
      });
      for (const doc of docs) {
        if (doc.data.status === 'dispatching') {
          await finishBatch(ctx, doc.data, knownParent);
        }
      }
    };

    const loadDelegationsInOrder = async (
      ctx: RuntimeContext,
      ids: readonly string[]
    ): Promise<DelegationRecord[]> => {
      const store = handles.storeFor(ctx);
      const out: DelegationRecord[] = [];
      for (const id of ids) {
        const doc = await store.get<DelegationRecord>(DELEGATIONS_COLLECTION, id);
        if (doc) out.push(doc.data);
      }
      return out;
    };

    type InternalSpawnBatchResult =
      | {
          readonly admitted: true;
          readonly batch: DelegationBatchRecord;
          readonly delegations: readonly DelegationRecord[];
          readonly childTasks: readonly TaskRecord[];
        }
      | {
          readonly admitted: false;
          readonly code: string;
          readonly reason?: string;
          readonly decidedBy?: string;
        };

    const spawnBatchInternal = async (
      ctx: RuntimeContext,
      input: SpawnBatchInput
    ): Promise<InternalSpawnBatchResult> => {
      const parentTaskId = requireNonEmptyString(input.parentTaskId, 'parentTaskId');
      if (!Array.isArray(input.items) || input.items.length === 0) {
        throw codedError('INVALID_DELEGATION_BATCH', 'Batch requires at least one delegation item.');
      }
      if (input.items.length > maxBatchSize) {
        throw codedError(
          'INVALID_DELEGATION_BATCH',
          `Batch size ${input.items.length} exceeds maxBatchSize (${maxBatchSize}).`
        );
      }
      const normalizedItems: BatchItem[] = input.items.map((item, idx) => validateBatchItem(item, idx));

      const parentTask = await tasks.getTask(ctx, parentTaskId);
      if (!parentTask) {
        throw codedError('PARENT_TASK_NOT_FOUND', `Parent task "${parentTaskId}" not found.`);
      }

      const store = handles.storeFor(ctx);
      const batchKey =
        typeof input.batchKey === 'string' && input.batchKey.trim().length > 0
          ? input.batchKey.trim()
          : stableHash([parentTask.id, normalizedItems.map(stripEphemeralForHash)]);
      const batchId = `bat_${stableHash([parentTask.id, batchKey])}`;

      // 2. If the batch already exists, skip guards and finish Phase B (crash recovery / idempotent retry).
      const existingBatchDoc = await store.get<DelegationBatchRecord>(BATCHES_COLLECTION, batchId);
      if (existingBatchDoc) {
        const { batch, childTasks } = await finishBatch(ctx, existingBatchDoc.data, parentTask);
        const delegations = await loadDelegationsInOrder(ctx, batch.delegationIds);
        return { admitted: true, batch, delegations, childTasks };
      }

      // Finish any earlier `dispatching` batches for this parent before creating a new one.
      await finishDispatchingBatchesForParent(ctx, parentTask.id, parentTask);

      // 3. Guards & depth check: check every item BEFORE anything is written.
      const parentLinks = await store.query<DelegationRecord>(DELEGATIONS_COLLECTION, {
        index: 'by_child',
        values: [parentTask.id],
      });
      const depth = (parentLinks[0]?.data.depth ?? 0) + 1;
      if (depth > maxDepth) {
        return {
          admitted: false,
          code: 'MAX_DELEGATION_DEPTH_EXCEEDED',
          reason: `Delegation depth ${depth} exceeds maxDepth (${maxDepth}).`,
          decidedBy: DELEGATION_KIT.id,
        };
      }

      const inheritedScopeId = budgetScopeFor({
        goalId: parentTask.goalId,
        scopeId: parentTask.scopeId,
        taskId: parentTask.id,
      })!;

      for (const item of normalizedItems) {
        const guardInput: DelegationSpawnInput = {
          parentTaskId: parentTask.id,
          taskId: parentTask.id,
          ...(parentTask.goalId !== undefined ? { goalId: parentTask.goalId } : {}),
          scopeId: inheritedScopeId,
          depth,
          ...(item.assignee !== undefined ? { assignee: item.assignee } : {}),
        };
        const guard = await handles.runGuards(POINT_DELEGATION_SPAWN, ctx, guardInput);
        if (guard.decision !== 'allow') {
          return {
            admitted: false,
            code: guard.code ?? 'DELEGATION_DENIED',
            ...(guard.reason !== undefined ? { reason: guard.reason } : {}),
            ...(guard.decidedBy !== undefined ? { decidedBy: guard.decidedBy } : {}),
          };
        }
      }

      // Every item must be creatable before anything is written: a refused item in a written batch
      // would be found only in Phase B, after its delegation record already exists.
      for (let i = 0; i < normalizedItems.length; i++) {
        try {
          await tasks.checkCreateTask(
            ctx,
            childCreateInput(ctx, parentTask, normalizedItems[i]!, `${parentTask.id}:d:check:${i}`, inheritedScopeId, false)
          );
        } catch (err) {
          if (!isTaskCreateRefusal(err)) throw err;
          return { admitted: false, code: err.code, reason: `items[${i}]: ${err.message}` };
        }
      }

      // 4. Phase A (one atomic commit): batch record (`dispatching`) + every active DelegationRecord.
      const now = ctx.nowIso();
      const shortBatch = batchId.slice(4, 12);
      const delegationIds: string[] = [];
      const childTaskIds: string[] = [];
      const records: DelegationRecord[] = [];
      const writes: WriteOp[] = [];

      for (let i = 0; i < normalizedItems.length; i++) {
        const item = normalizedItems[i]!;
        const delId = `del_${stableHash([batchId, i])}`;
        const childTaskId = `${parentTask.id}:d:${shortBatch}:${i}`;
        delegationIds.push(delId);
        childTaskIds.push(childTaskId);
        const record: DelegationRecord = {
          id: delId,
          tenantId: ctx.tenantId,
          parentTaskId: parentTask.id,
          childTaskId,
          scopeId: inheritedScopeId,
          ...(parentTask.goalId !== undefined ? { goalId: parentTask.goalId } : {}),
          depth,
          ...(item.assignee !== undefined ? { assignee: item.assignee } : {}),
          ...(item.arbiterId !== undefined ? { arbiterId: item.arbiterId } : {}),
          ...(item.parentRunId !== undefined ? { parentRunId: item.parentRunId } : {}),
          ...(item.callId !== undefined ? { callId: item.callId } : {}),
          status: 'active',
          createdAt: now,
          updatedAt: now,
        };
        records.push(record);
      }

      const initialBatch: DelegationBatchRecord = {
        id: batchId,
        tenantId: ctx.tenantId,
        parentTaskId: parentTask.id,
        batchKey,
        delegationIds,
        childTaskIds,
        status: 'dispatching',
        items: normalizedItems,
        createdAt: now,
      };
      writes.push({
        kind: 'put',
        collection: BATCHES_COLLECTION,
        id: batchId,
        data: initialBatch as unknown as Record<string, unknown>,
        expectedVersion: 0,
      });
      for (const rec of records) {
        writes.push({
          kind: 'put',
          collection: DELEGATIONS_COLLECTION,
          id: rec.id,
          data: rec as unknown as Record<string, unknown>,
          expectedVersion: 0,
        });
      }

      let committedBatch = initialBatch;
      try {
        await store.commit({ writes });
      } catch (err) {
        if (!isCasConflict(err)) throw err;
        const winner = await store.get<DelegationBatchRecord>(BATCHES_COLLECTION, batchId);
        if (!winner) throw err;
        committedBatch = winner.data;
      }

      // 5 & 6. Phase B: create child tasks and mark batch `dispatched`.
      const { batch, childTasks } = await finishBatch(ctx, committedBatch, parentTask);
      const finalDelegations = await loadDelegationsInOrder(ctx, batch.delegationIds);
      return { admitted: true, batch, delegations: finalDelegations, childTasks };
    };

    /**
     * Finalizes active delegation records for `childTaskId` AND resolves any newly satisfied
     * waiting barriers in the SAME atomic commit (emitting `signal.resolved` for each).
     * Also safe on redelivery: if the delegation is already finalized, still checks waiting barriers.
     */
    const finalizeChildDelegations = async (
      ctx: RuntimeContext,
      childTaskId: string,
      eventHaltCode?: string,
      /** Set when the child task was refused and will never exist: the delegation fails with this code. */
      refusal?: { readonly code: string; readonly reason: string }
    ): Promise<void> => {
      const store = handles.storeFor(ctx);
      const matches = await store.query<DelegationRecord>(DELEGATIONS_COLLECTION, {
        index: 'by_child',
        values: [childTaskId],
      });
      if (matches.length === 0) return;

      let outcome: {
        readonly status: DelegationStatus;
        readonly childTainted: boolean;
        readonly output?: string;
        readonly structuredOutput?: unknown;
        readonly haltCode?: string;
        readonly haltReason?: string;
      };
      if (refusal !== undefined) {
        outcome = { status: 'failed', childTainted: false, haltCode: refusal.code, haltReason: refusal.reason };
      } else {
        const childTask = await tasks.getTask(ctx, childTaskId);
        if (!childTask || !isTerminalTaskStatus(childTask.status)) return;
        const childRun = await tasks.getLatestRunForTask(ctx, childTaskId);
        const status: DelegationStatus = childTask.status === 'completed' ? 'completed' : 'failed';
        const haltCode = childTask.haltCode ?? eventHaltCode;
        outcome = {
          status,
          childTainted: childRun !== undefined ? childRun.checkpoint.tainted : true,
          ...(status === 'completed' && childTask.output !== undefined ? { output: childTask.output } : {}),
          ...(status === 'completed' && childTask.structuredOutput !== undefined
            ? { structuredOutput: childTask.structuredOutput }
            : {}),
          ...(status === 'failed' && haltCode !== undefined ? { haltCode } : {}),
          ...(status === 'failed' && childTask.haltReason !== undefined ? { haltReason: childTask.haltReason } : {}),
        };
      }
      const nextStatus = outcome.status;

      for (const candidate of matches) {
        let siblingsToHalt: string[] = [];

        for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
          siblingsToHalt = [];
          const fresh = await store.get<DelegationRecord>(DELEGATIONS_COLLECTION, candidate.id);
          if (!fresh) break;

          const now = ctx.nowIso();
          const writes: WriteOp[] = [];
          const events: EventInput[] = [];

          let effectiveRecord = fresh.data;
          if (fresh.data.status === 'active') {
            const { status: _status, ...outcomeFields } = outcome;
            effectiveRecord = {
              ...fresh.data,
              ...outcomeFields,
              status: nextStatus,
              updatedAt: now,
              completedAt: now,
            };
            writes.push({
              kind: 'put',
              collection: DELEGATIONS_COLLECTION,
              id: effectiveRecord.id,
              data: effectiveRecord as unknown as Record<string, unknown>,
              expectedVersion: fresh.version,
            });
            const signalPayload: SignalResolvedPayload = {
              kind: DELEGATION_SIGNAL_KIND,
              ref: effectiveRecord.id,
              taskId: effectiveRecord.parentTaskId,
              outcome: nextStatus,
            };
            events.push({
              type: EVENT_SIGNAL_RESOLVED,
              source: DELEGATION_KIT.id,
              traceId: ctx.traceId,
              payload: signalPayload,
            });
          }

          // Check all waiting barriers of the parent that include this delegation.
          const parentBarriers = await store.query<DelegationBarrierRecord>(BARRIERS_COLLECTION, {
            index: 'by_parent',
            values: [effectiveRecord.parentTaskId],
          });
          for (const barrierDoc of parentBarriers) {
            const b = barrierDoc.data;
            if (b.status !== 'waiting' || !b.delegationIds.includes(effectiveRecord.id)) continue;

            const barrierRecs: DelegationRecord[] = [];
            for (const delId of b.delegationIds) {
              if (delId === effectiveRecord.id) {
                barrierRecs.push(effectiveRecord);
              } else {
                const other = await store.get<DelegationRecord>(DELEGATIONS_COLLECTION, delId);
                if (other) barrierRecs.push(other.data);
              }
            }
            if (barrierRecs.length !== b.delegationIds.length) continue;

            const outcome = evaluateBarrier(b.mode, barrierRecs);
            if (!outcome) continue;

            const resolvedBarrier: DelegationBarrierRecord = {
              ...b,
              status: 'resolved',
              outcome,
              resolvedAt: now,
            };
            writes.push({
              kind: 'put',
              collection: BARRIERS_COLLECTION,
              id: b.id,
              data: resolvedBarrier as unknown as Record<string, unknown>,
              expectedVersion: barrierDoc.version,
            });
            const barrierPayload: SignalResolvedPayload = {
              kind: DELEGATION_BARRIER_WAIT_KIND,
              ref: b.id,
              taskId: b.parentTaskId,
              outcome,
            };
            events.push({
              type: EVENT_SIGNAL_RESOLVED,
              source: DELEGATION_KIT.id,
              traceId: ctx.traceId,
              payload: barrierPayload,
            });

            if (b.mode === 'any' && outcome === 'first_completed') {
              for (const rec of barrierRecs) {
                if (rec.status === 'active' && rec.childTaskId !== childTaskId) {
                  siblingsToHalt.push(rec.childTaskId);
                }
              }
            }
          }

          if (writes.length === 0) break;

          try {
            await store.commit({ writes, events });
            break;
          } catch (err) {
            if (!isCasConflict(err) || attempt + 1 >= MAX_CAS_RETRIES) throw err;
            await casRetryDelay(attempt, `${ctx.runId ?? ctx.taskId ?? ctx.traceId}`);
          }
        }

        for (const siblingChildId of new Set(siblingsToHalt)) {
          await haltSiblingBestEffort(ctx, siblingChildId);
        }
      }
    };

    /** Resolves an open dispute automatically when its expiry timer fires (no arbiter check). */
    const resolveDisputeOnTimeout = async (ctx: RuntimeContext, disputeId: string): Promise<void> => {
      const store = handles.storeFor(ctx);
      for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
        const doc = await store.get<DisputeRecord>(DISPUTES_COLLECTION, disputeId);
        if (!doc) return;
        const d = doc.data;
        if (d.status !== 'open' || d.expiresAtMs === undefined || ctx.nowMs() < d.expiresAtMs) return;

        const now = ctx.nowIso();
        const decision = d.timeoutDecision ?? 'timeout';
        const updated: DisputeRecord = {
          ...d,
          status: 'resolved',
          decision,
          timedOut: true,
          updatedAt: now,
          resolvedAt: now,
        };
        const signalPayload: SignalResolvedPayload = {
          kind: DISPUTE_SIGNAL_KIND,
          ref: updated.id,
          taskId: updated.taskId,
          outcome: decision,
          byClock: true,
        };
        try {
          await store.commit({
            writes: [
              {
                kind: 'put',
                collection: DISPUTES_COLLECTION,
                id: updated.id,
                data: updated as unknown as Record<string, unknown>,
                expectedVersion: doc.version,
              },
            ],
            events: [
              {
                type: EVENT_SIGNAL_RESOLVED,
                source: DELEGATION_KIT.id,
                traceId: ctx.traceId,
                payload: signalPayload,
              },
              {
                type: EVENT_DELEGATION_BARRIER_TIMED_OUT,
                source: DELEGATION_KIT.id,
                traceId: ctx.traceId,
                payload: {
                  kind: DISPUTE_SIGNAL_KIND,
                  ref: updated.id,
                  taskId: updated.taskId,
                  decision,
                } satisfies DelegationBarrierTimedOutPayload,
              },
            ],
          });
          return;
        } catch (err) {
          if (!isCasConflict(err) || attempt + 1 >= MAX_CAS_RETRIES) throw err;
          await casRetryDelay(attempt, `${ctx.runId ?? ctx.taskId ?? ctx.traceId}`);
        }
      }
    };

    const delegationPort: DelegationPort = {
      async spawn(ctx: RuntimeContext, input: SpawnDelegationInput): Promise<SpawnDelegationResult> {
        const { parentTaskId, batchKey, ...item } = input;
        const res = await spawnBatchInternal(ctx, {
          parentTaskId,
          ...(batchKey !== undefined ? { batchKey } : {}),
          items: [item],
        });
        if (!res.admitted) return res;
        const delegation = res.delegations[0]!;
        const childTask = res.childTasks.find((t) => t.id === delegation.childTaskId);
        if (!childTask) {
          // Only a batch written before items were checked can get here: its child was refused.
          return {
            admitted: false,
            code: delegation.haltCode ?? 'DELEGATION_CHILD_REFUSED',
            ...(delegation.haltReason !== undefined ? { reason: delegation.haltReason } : {}),
          };
        }
        return { admitted: true, delegation, childTask };
      },

      async spawnBatch(
        ctx: RuntimeContext,
        input: SpawnBatchInput
      ): Promise<{ readonly batch: DelegationBatchRecord; readonly delegations: readonly DelegationRecord[] }> {
        const res = await spawnBatchInternal(ctx, input);
        if (!res.admitted) {
          throw Object.assign(new Error(res.reason ?? `Delegation batch refused (${res.code}).`), {
            code: res.code,
            ...(res.decidedBy !== undefined ? { decidedBy: res.decidedBy } : {}),
          });
        }
        return { batch: res.batch, delegations: res.delegations };
      },

      async awaitDelegations(
        ctx: RuntimeContext,
        input: { readonly delegationIds: readonly string[]; readonly mode: 'all' | 'any' }
      ): Promise<{ readonly barrier: DelegationBarrierRecord; readonly delegations: readonly DelegationRecord[] }> {
        if (!Array.isArray(input.delegationIds) || input.delegationIds.length === 0) {
          throw codedError('INVALID_DELEGATION_BARRIER', 'awaitDelegations requires a non-empty delegationIds array.');
        }
        if (input.mode !== 'all' && input.mode !== 'any') {
          throw codedError('INVALID_DELEGATION_BARRIER', `Barrier mode must be "all" or "any", got "${String(input.mode)}".`);
        }
        const cleanedIds = input.delegationIds.map((id) =>
          requireNonEmptyString(id, 'delegationIds[]', 'INVALID_DELEGATION_BARRIER')
        );
        const sortedIds = [...new Set(cleanedIds)].sort(compareText);

        const callerTaskId = ctx.taskId;
        const store = handles.storeFor(ctx);

        // 1. Ownership check: every delegation must exist and belong to ctx.taskId.
        const initialRecords: DelegationRecord[] = [];
        for (const id of sortedIds) {
          const doc = await store.get<DelegationRecord>(DELEGATIONS_COLLECTION, id);
          if (!doc || !callerTaskId || doc.data.parentTaskId !== callerTaskId) {
            throw codedError(
              CODE_DELEGATION_NOT_OWNED,
              `Delegation "${id}" does not belong to task "${callerTaskId ?? '(none)'}".`
            );
          }
          initialRecords.push(doc.data);
        }
        const parentTaskId = callerTaskId!;

        // 2. Finish any dispatching batches for this parent before waiting.
        await finishDispatchingBatchesForParent(ctx, parentTaskId);

        // 3. Create waiting barrier if absent.
        const barrierId = `bar_${stableHash([parentTaskId, input.mode, sortedIds])}`;
        const existingBarrier = await store.get<DelegationBarrierRecord>(BARRIERS_COLLECTION, barrierId);
        if (!existingBarrier) {
          const createdBarrier: DelegationBarrierRecord = {
            id: barrierId,
            tenantId: ctx.tenantId,
            parentTaskId,
            mode: input.mode,
            delegationIds: sortedIds,
            status: 'waiting',
            createdAt: ctx.nowIso(),
          };
          try {
            await store.commit({
              writes: [
                {
                  kind: 'put',
                  collection: BARRIERS_COLLECTION,
                  id: barrierId,
                  data: createdBarrier as unknown as Record<string, unknown>,
                  expectedVersion: 0,
                },
              ],
            });
          } catch (err) {
            if (!isCasConflict(err)) throw err;
          }
        }

        // 4. Double-read AFTER barrier commit to catch any child that finished in the window.
        const freshRecords = await loadDelegationsInOrder(ctx, sortedIds);
        const outcome = evaluateBarrier(input.mode, freshRecords);

        // 5. If satisfied, flip barrier to `resolved` by CAS and return immediately (no wait).
        if (outcome !== undefined) {
          let finalBarrier: DelegationBarrierRecord | undefined;
          let flippedJustNow = false;
          for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
            const barrierDoc = await store.get<DelegationBarrierRecord>(BARRIERS_COLLECTION, barrierId);
            if (!barrierDoc) break;
            if (barrierDoc.data.status === 'resolved') {
              finalBarrier = barrierDoc.data;
              break;
            }
            const resolved: DelegationBarrierRecord = {
              ...barrierDoc.data,
              status: 'resolved',
              outcome,
              resolvedAt: ctx.nowIso(),
            };
            try {
              await store.commit({
                writes: [
                  {
                    kind: 'put',
                    collection: BARRIERS_COLLECTION,
                    id: barrierId,
                    data: resolved as unknown as Record<string, unknown>,
                    expectedVersion: barrierDoc.version,
                  },
                ],
              });
              finalBarrier = resolved;
              flippedJustNow = true;
              break;
            } catch (err) {
              if (!isCasConflict(err) || attempt + 1 >= MAX_CAS_RETRIES) throw err;
              await casRetryDelay(attempt, `${ctx.runId ?? ctx.taskId ?? ctx.traceId}`);
            }
          }
          if (flippedJustNow && input.mode === 'any' && outcome === 'first_completed') {
            for (const rec of freshRecords) {
              if (rec.status === 'active') {
                await haltSiblingBestEffort(ctx, rec.childTaskId);
              }
            }
          }
          const latestBarrier =
            finalBarrier ?? (await store.get<DelegationBarrierRecord>(BARRIERS_COLLECTION, barrierId))!.data;
          return { barrier: latestBarrier, delegations: freshRecords };
        }

        const currentBarrier = (await store.get<DelegationBarrierRecord>(BARRIERS_COLLECTION, barrierId))!.data;
        return { barrier: currentBarrier, delegations: freshRecords };
      },

      async getDelegation(ctx, delegationId) {
        const doc = await handles.storeFor(ctx).get<DelegationRecord>(DELEGATIONS_COLLECTION, delegationId);
        return doc?.data;
      },

      async listForParent(ctx, parentTaskId, options?: ListDelegationsOptions) {
        // The store pages by record id (the keyset cursor), so a parent with many children is never
        // loaded whole to return one page.
        const limit =
          options?.limit !== undefined && Number.isFinite(options.limit) ? Math.max(0, Math.floor(options.limit)) : undefined;
        if (limit === 0) return [];
        const docs = await handles.storeFor(ctx).query<DelegationRecord>(DELEGATIONS_COLLECTION, {
          index: 'by_parent',
          values: [parentTaskId],
          ...(options?.afterId !== undefined ? { afterId: options.afterId } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        return docs.map((d) => d.data);
      },

      async getByChildTask(ctx, childTaskId) {
        const docs = await handles.storeFor(ctx).query<DelegationRecord>(DELEGATIONS_COLLECTION, {
          index: 'by_child',
          values: [childTaskId],
        });
        return docs[0]?.data;
      },

      async raiseDispute(ctx: RuntimeContext, input: RaiseDisputeInput): Promise<DisputeRecord> {
        const taskId = requireNonEmptyString(input.taskId, 'taskId');
        const topic = requireNonEmptyString(input.topic, 'topic');
        const task = await tasks.getTask(ctx, taskId);
        if (!task) {
          throw codedError('TASK_NOT_FOUND', `Task "${taskId}" not found.`);
        }
        if (!Array.isArray(input.positions) || input.positions.length < 2) {
          throw codedError('INVALID_DISPUTE', 'A dispute requires at least 2 competing positions.');
        }

        const normalizedPositions: DelegationPosition[] = [];
        const distinctAgents = new Set<string>();
        for (const pos of input.positions) {
          const agentId = requireNonEmptyString(pos?.agentId, 'positions[].agentId', 'INVALID_DISPUTE');
          const proposal = requireNonEmptyString(pos?.proposal, 'positions[].proposal', 'INVALID_DISPUTE');
          distinctAgents.add(agentId);
          normalizedPositions.push({
            agentId,
            proposal,
            ...(pos.rationale !== undefined ? { rationale: pos.rationale } : {}),
            ...(pos.evidenceIds !== undefined ? { evidenceIds: [...pos.evidenceIds] } : {}),
          });
        }
        if (distinctAgents.size < 2) {
          throw codedError('INVALID_DISPUTE', 'A dispute requires positions from at least 2 distinct agents.');
        }

        const arbiterId =
          typeof input.arbiterId === 'string' && input.arbiterId.trim().length > 0
            ? input.arbiterId.trim()
            : defaultArbiterId;
        if (!arbiterId) {
          throw codedError('ARBITER_REQUIRED', 'Dispute requires an arbiterId or configured defaultArbiterId.');
        }

        let expiresAtMs: number | undefined;
        if (input.expiresAtMs !== undefined) {
          if (typeof input.expiresAtMs !== 'number' || !Number.isFinite(input.expiresAtMs) || input.expiresAtMs <= 0) {
            throw codedError('INVALID_DISPUTE', 'Dispute expiresAtMs must be a positive finite timestamp.');
          }
          expiresAtMs = Math.floor(input.expiresAtMs);
        }
        let timeoutDecision: string | undefined;
        if (input.timeoutDecision !== undefined) {
          timeoutDecision = requireNonEmptyString(input.timeoutDecision, 'timeoutDecision', 'INVALID_DISPUTE');
        } else if (expiresAtMs !== undefined) {
          timeoutDecision = 'timeout';
        }

        const now = ctx.nowIso();
        const dispute: DisputeRecord = {
          id: ctx.nextId('dsp'),
          tenantId: ctx.tenantId,
          taskId: task.id,
          topic,
          positions: normalizedPositions,
          arbiterId,
          status: 'open',
          ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
          ...(timeoutDecision !== undefined ? { timeoutDecision } : {}),
          createdAt: now,
          updatedAt: now,
        };

        const disputeOpenedPayload: DelegationDisputeOpenedPayload = {
          disputeId: dispute.id,
          taskId: dispute.taskId,
          arbiterId: dispute.arbiterId,
          positionCount: dispute.positions.length,
          ...(dispute.expiresAtMs !== undefined ? { expiresAtMs: dispute.expiresAtMs } : {}),
        };
        await handles.storeFor(ctx).commit({
          writes: [
            {
              kind: 'put',
              collection: DISPUTES_COLLECTION,
              id: dispute.id,
              data: dispute as unknown as Record<string, unknown>,
              expectedVersion: 0,
            },
          ],
          events: [
            {
              type: EVENT_DELEGATION_DISPUTE_OPENED,
              source: DELEGATION_KIT.id,
              traceId: ctx.traceId,
              payload: disputeOpenedPayload,
            },
          ],
        });

        const scheduler = handles.getPort<SchedulerPort>(SCHEDULER_PORT);
        if (scheduler && dispute.expiresAtMs !== undefined) {
          await scheduler
            .scheduleTimer(ctx, {
              id: `${DISPUTE_TIMER_PREFIX}${dispute.id}`,
              dueAtMs: dispute.expiresAtMs,
              purpose: 'dispute-timeout',
            })
            .catch(() => undefined);
        }

        if (input.parkTask === true) {
          await tasks.transitionTask(ctx, task.id, SIGNAL_WAITING, {
            waitingFor: { kind: DISPUTE_SIGNAL_KIND, ref: dispute.id },
          });
        }

        return dispute;
      },

      async getDispute(ctx, disputeId) {
        const doc = await handles.storeFor(ctx).get<DisputeRecord>(DISPUTES_COLLECTION, disputeId);
        return doc?.data;
      },

      async listDisputes(ctx, filter) {
        const store = handles.storeFor(ctx);
        const docs = filter?.taskId
          ? await store.query<DisputeRecord>(DISPUTES_COLLECTION, { index: 'by_task', values: [filter.taskId] })
          : filter?.status
            ? await store.query<DisputeRecord>(DISPUTES_COLLECTION, { index: 'by_status', values: [filter.status] })
            : [
                ...(await store.query<DisputeRecord>(DISPUTES_COLLECTION, { index: 'by_status', values: ['open'] })),
                ...(await store.query<DisputeRecord>(DISPUTES_COLLECTION, {
                  index: 'by_status',
                  values: ['resolved'],
                })),
              ];
        return docs
          .map((d) => d.data)
          .filter((d) => (filter?.status ? d.status === filter.status : true))
          .filter((d) => (filter?.taskId ? d.taskId === filter.taskId : true));
      },

      async resolveDispute(ctx: RuntimeContext, input: ResolveDisputeInput): Promise<DisputeRecord> {
        const disputeId = requireNonEmptyString(input.disputeId, 'disputeId', 'INVALID_DISPUTE');
        const decision = requireNonEmptyString(input.decision, 'decision', 'INVALID_DISPUTE');
        const actorId = typeof ctx.actorId === 'string' && ctx.actorId.trim().length > 0 ? ctx.actorId.trim() : undefined;
        const store = handles.storeFor(ctx);

        for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
          const doc = await store.get<DisputeRecord>(DISPUTES_COLLECTION, disputeId);
          if (!doc) {
            throw codedError('DISPUTE_NOT_FOUND', `Dispute "${disputeId}" not found.`);
          }
          if (doc.data.status !== 'open') {
            throw codedError('DISPUTE_ALREADY_RESOLVED', `Dispute "${disputeId}" is already resolved.`);
          }
          if (!actorId || actorId !== doc.data.arbiterId) {
            throw codedError(
              'ARBITER_MISMATCH',
              `Only named arbiter "${doc.data.arbiterId}" can resolve dispute "${disputeId}".`
            );
          }

          let chosenAgentId: string | undefined;
          if (input.chosenAgentId !== undefined) {
            const candidate = requireNonEmptyString(input.chosenAgentId, 'chosenAgentId', 'INVALID_DISPUTE_CHOICE');
            if (!doc.data.positions.some((p) => p.agentId === candidate)) {
              throw codedError(
                'INVALID_DISPUTE_CHOICE',
                `Chosen agent "${candidate}" has no position in dispute "${disputeId}".`
              );
            }
            chosenAgentId = candidate;
          }

          const now = ctx.nowIso();
          const updated: DisputeRecord = {
            ...doc.data,
            status: 'resolved',
            updatedAt: now,
            resolvedAt: now,
            resolvedBy: actorId,
            decision,
            ...(chosenAgentId !== undefined ? { chosenAgentId } : {}),
            ...(input.rationale !== undefined ? { rationale: input.rationale } : {}),
          };

          const signalPayload: SignalResolvedPayload = {
            kind: DISPUTE_SIGNAL_KIND,
            ref: updated.id,
            taskId: updated.taskId,
            outcome: updated.chosenAgentId ? `${updated.chosenAgentId}: ${updated.decision}` : updated.decision,
          };

          try {
            await store.commit({
              writes: [
                {
                  kind: 'put',
                  collection: DISPUTES_COLLECTION,
                  id: updated.id,
                  data: updated as unknown as Record<string, unknown>,
                  expectedVersion: doc.version,
                },
              ],
              events: [
                {
                  type: EVENT_SIGNAL_RESOLVED,
                  source: DELEGATION_KIT.id,
                  traceId: ctx.traceId,
                  payload: signalPayload,
                },
              ],
            });
            return updated;
          } catch (err) {
            if (!isCasConflict(err) || attempt + 1 >= MAX_CAS_RETRIES) throw err;
            await casRetryDelay(attempt, `${ctx.runId ?? ctx.taskId ?? ctx.traceId}`);
          }
        }
        throw codedError('CAS_CONFLICT', `Could not commit resolution for dispute "${disputeId}".`);
      },
    };

    const formatFinishedDelegation = (rec: DelegationRecord) => ({
      untrusted: rec.childTainted !== false,
      data: {
        status: rec.status,
        delegationId: rec.id,
        childTaskId: rec.childTaskId,
        ...(rec.output !== undefined ? { output: rec.output } : {}),
        ...(rec.structuredOutput !== undefined ? { structuredOutput: rec.structuredOutput } : {}),
        ...(rec.haltCode !== undefined ? { haltCode: rec.haltCode } : {}),
        ...(rec.haltReason !== undefined ? { haltReason: rec.haltReason } : {}),
      },
    });

    return {
      ports: { [DELEGATION_PORT]: delegationPort },
      events: {
        [EVENT_TASK_CHANGED]: async (ev, ctx) => {
          const payload = (ev.payload ?? {}) as Partial<TaskChangedPayload>;
          if (typeof payload.taskId !== 'string' || payload.status === undefined) return;
          if (!isTerminalTaskStatus(payload.status)) return;
          await finalizeChildDelegations(ctx, payload.taskId, payload.haltCode);
        },
        [EVENT_SIGNAL_RESOLVED]: async (ev, ctx) => {
          const signal = (ev.payload ?? {}) as Partial<SignalResolvedPayload>;
          if (signal.kind !== TIMER_SIGNAL_KIND || typeof signal.ref !== 'string') return;
          if (!signal.ref.startsWith(DISPUTE_TIMER_PREFIX)) return;
          await resolveDisputeOnTimeout(ctx, signal.ref.slice(DISPUTE_TIMER_PREFIX.length));
        },
      },
      start() {
        const tools = handles.getPort<ToolsPort>(TOOLS_PORT);
        if (!tools) return;

        if (!tools.getTool(DELEGATION_DELEGATE_TOOL)) {
          tools.registerTool({
            name: DELEGATION_DELEGATE_TOOL,
            description: 'Delegate a bounded sub-task inheriting the caller scope and wait until it completes.',
            effect: 'read',
            inputSchema: {
              type: 'object',
              required: ['prompt'],
              additionalProperties: false,
              properties: {
                prompt: { type: 'string', minLength: 1 },
                assignee: { type: 'string', minLength: 1 },
                arbiterId: { type: 'string', minLength: 1 },
              },
            },
            async execute(args, env) {
              if ((env.ctx.mode ?? 'live') !== 'live') {
                return {
                  untrusted: false,
                  data: { status: 'skipped', reason: 'Delegation is skipped outside live mode.' },
                };
              }
              const parentTaskId = env.ctx.taskId;
              if (!parentTaskId) {
                return {
                  untrusted: false,
                  data: {
                    status: 'denied',
                    code: 'PARENT_TASK_REQUIRED',
                    reason: `${DELEGATION_DELEGATE_TOOL} requires an active task context.`,
                  },
                };
              }

              if (env.callId !== undefined) {
                const existing = (await delegationPort.listForParent(env.ctx, parentTaskId)).find(
                  (r) => r.callId === env.callId && r.parentRunId === env.ctx.runId
                );
                if (existing) {
                  if (existing.status === 'active') {
                    return {
                      untrusted: false,
                      data: { status: SIGNAL_WAITING, delegationId: existing.id, childTaskId: existing.childTaskId },
                      wait: { kind: DELEGATION_SIGNAL_KIND, ref: existing.id },
                    };
                  }
                  return formatFinishedDelegation(existing);
                }
              }

              const res = await delegationPort.spawn(env.ctx, {
                parentTaskId,
                prompt: args.prompt as string,
                ...(typeof args.assignee === 'string' ? { assignee: args.assignee } : {}),
                ...(typeof args.arbiterId === 'string' ? { arbiterId: args.arbiterId } : {}),
                ...(env.ctx.runId !== undefined ? { parentRunId: env.ctx.runId } : {}),
                ...(env.callId !== undefined ? { callId: env.callId } : {}),
              });
              if (!res.admitted) {
                return {
                  untrusted: false,
                  data: {
                    status: 'denied',
                    code: res.code,
                    ...(res.reason !== undefined ? { reason: res.reason } : {}),
                    ...(res.decidedBy !== undefined ? { decidedBy: res.decidedBy } : {}),
                  },
                };
              }
              if (res.delegation.status !== 'active') {
                return formatFinishedDelegation(res.delegation);
              }
              return {
                untrusted: false,
                data: {
                  status: SIGNAL_WAITING,
                  delegationId: res.delegation.id,
                  childTaskId: res.delegation.childTaskId,
                },
                wait: { kind: DELEGATION_SIGNAL_KIND, ref: res.delegation.id },
              };
            },
          });
        }

        if (!tools.getTool(DELEGATION_START_TOOL)) {
          tools.registerTool({
            name: DELEGATION_START_TOOL,
            description: 'Start a delegated sub-task without waiting.',
            effect: 'read',
            inputSchema: {
              type: 'object',
              required: ['prompt'],
              additionalProperties: false,
              properties: {
                prompt: { type: 'string', minLength: 1 },
                assignee: { type: 'string', minLength: 1 },
                arbiterId: { type: 'string', minLength: 1 },
                workerRole: { type: 'string', minLength: 1 },
                agentDefId: { type: 'string', minLength: 1 },
                procedureInput: { type: 'object' },
                batchKey: { type: 'string', minLength: 1 },
              },
            },
            async execute(args, env) {
              if ((env.ctx.mode ?? 'live') !== 'live') {
                return {
                  untrusted: false,
                  data: { status: 'skipped', reason: 'Delegation is skipped outside live mode.' },
                };
              }
              const parentTaskId = env.ctx.taskId;
              if (!parentTaskId) {
                return {
                  untrusted: false,
                  data: {
                    status: 'denied',
                    code: 'PARENT_TASK_REQUIRED',
                    reason: `${DELEGATION_START_TOOL} requires an active task context.`,
                  },
                };
              }
              const res = await spawnBatchInternal(env.ctx, {
                parentTaskId,
                ...(typeof args.batchKey === 'string' ? { batchKey: args.batchKey } : {}),
                items: [
                  {
                    prompt: args.prompt as string,
                    ...(typeof args.assignee === 'string' ? { assignee: args.assignee } : {}),
                    ...(typeof args.arbiterId === 'string' ? { arbiterId: args.arbiterId } : {}),
                    ...(typeof args.workerRole === 'string' ? { workerRole: args.workerRole } : {}),
                    ...(typeof args.agentDefId === 'string' ? { agentDefId: args.agentDefId } : {}),
                    ...(args.procedureInput !== undefined
                      ? { procedureInput: args.procedureInput as Readonly<Record<string, unknown>> }
                      : {}),
                    ...(env.ctx.runId !== undefined ? { parentRunId: env.ctx.runId } : {}),
                    ...(env.callId !== undefined ? { callId: env.callId } : {}),
                  },
                ],
              });
              if (!res.admitted) {
                return {
                  untrusted: false,
                  data: {
                    status: 'denied',
                    code: res.code,
                    ...(res.reason !== undefined ? { reason: res.reason } : {}),
                    ...(res.decidedBy !== undefined ? { decidedBy: res.decidedBy } : {}),
                  },
                };
              }
              const del = res.delegations[0]!;
              return {
                untrusted: false,
                data: {
                  status: 'started',
                  batchId: res.batch.id,
                  delegationId: del.id,
                  childTaskId: del.childTaskId,
                },
              };
            },
          });
        }

        if (!tools.getTool(DELEGATION_START_MANY_TOOL)) {
          tools.registerTool({
            name: DELEGATION_START_MANY_TOOL,
            description: 'Start a batch of delegated sub-tasks without waiting.',
            effect: 'read',
            inputSchema: {
              type: 'object',
              required: ['items'],
              additionalProperties: false,
              properties: {
                items: { type: 'array' },
                batchKey: { type: 'string', minLength: 1 },
              },
            },
            async execute(args, env) {
              if ((env.ctx.mode ?? 'live') !== 'live') {
                return {
                  untrusted: false,
                  data: { status: 'skipped', reason: 'Delegation is skipped outside live mode.' },
                };
              }
              const parentTaskId = env.ctx.taskId;
              if (!parentTaskId) {
                return {
                  untrusted: false,
                  data: {
                    status: 'denied',
                    code: 'PARENT_TASK_REQUIRED',
                    reason: `${DELEGATION_START_MANY_TOOL} requires an active task context.`,
                  },
                };
              }
              if (!Array.isArray(args.items) || args.items.length === 0) {
                throw codedError('INVALID_DELEGATION_BATCH', 'items must be a non-empty array of delegation specs.');
              }
              const validatedItems = args.items.map((raw, idx) => ({
                ...validateBatchItem(raw, idx),
                ...(env.ctx.runId !== undefined ? { parentRunId: env.ctx.runId } : {}),
                ...(env.callId !== undefined ? { callId: env.callId } : {}),
              }));
              const res = await spawnBatchInternal(env.ctx, {
                parentTaskId,
                ...(typeof args.batchKey === 'string' ? { batchKey: args.batchKey } : {}),
                items: validatedItems,
              });
              if (!res.admitted) {
                return {
                  untrusted: false,
                  data: {
                    status: 'denied',
                    code: res.code,
                    ...(res.reason !== undefined ? { reason: res.reason } : {}),
                    ...(res.decidedBy !== undefined ? { decidedBy: res.decidedBy } : {}),
                  },
                };
              }
              return {
                untrusted: false,
                data: {
                  status: 'started',
                  batchId: res.batch.id,
                  delegationIds: res.batch.delegationIds,
                  childTaskIds: res.batch.childTaskIds,
                },
              };
            },
          });
        }

        if (!tools.getTool(DELEGATION_AWAIT_TOOL)) {
          tools.registerTool({
            name: DELEGATION_AWAIT_TOOL,
            description: 'Wait for delegated sub-tasks (all or any) to settle.',
            effect: 'read',
            inputSchema: {
              type: 'object',
              required: ['delegationIds'],
              additionalProperties: false,
              properties: {
                delegationIds: { type: 'array' },
                mode: { type: 'string', enum: ['all', 'any'] },
              },
            },
            async execute(args, env) {
              if ((env.ctx.mode ?? 'live') !== 'live') {
                return {
                  untrusted: false,
                  data: { status: 'skipped', reason: 'Delegation await is skipped outside live mode.' },
                };
              }
              if (!Array.isArray(args.delegationIds) || args.delegationIds.length === 0) {
                throw codedError('INVALID_DELEGATION_BARRIER', 'delegationIds must be a non-empty array of strings.');
              }
              const ids: string[] = [];
              for (const raw of args.delegationIds) {
                ids.push(requireNonEmptyString(raw, 'delegationIds[]', 'INVALID_DELEGATION_BARRIER'));
              }
              const mode: 'all' | 'any' = args.mode === 'any' ? 'any' : 'all';
              const { barrier, delegations } = await delegationPort.awaitDelegations!(env.ctx, {
                delegationIds: ids,
                mode,
              });
              if (barrier.status === 'waiting') {
                return {
                  untrusted: false,
                  data: {
                    status: SIGNAL_WAITING,
                    barrierId: barrier.id,
                    mode: barrier.mode,
                    delegationIds: barrier.delegationIds,
                  },
                  wait: { kind: DELEGATION_BARRIER_WAIT_KIND, ref: barrier.id },
                };
              }
              return {
                // Matches formatFinishedDelegation: fail-safe untrusted unless every child finished clean.
                untrusted: delegations.some((r) => r.childTainted !== false),
                data: {
                  status: 'resolved',
                  barrierId: barrier.id,
                  mode: barrier.mode,
                  outcome: barrier.outcome,
                  results: delegations.map((rec) => ({
                    delegationId: rec.id,
                    childTaskId: rec.childTaskId,
                    status: rec.status,
                    ...(rec.output !== undefined ? { output: rec.output } : {}),
                    ...(rec.structuredOutput !== undefined ? { structuredOutput: rec.structuredOutput } : {}),
                    ...(rec.haltCode !== undefined ? { haltCode: rec.haltCode } : {}),
                    ...(rec.haltReason !== undefined ? { haltReason: rec.haltReason } : {}),
                  })),
                },
              };
            },
          });
        }
      },
    };
  },
};

export function createDelegationKit(): KitDefinition {
  return delegationKit;
}

export default delegationKit;
