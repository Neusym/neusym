import { budgetScopeFor } from '@neusym/contract-budget';
import {
  POINT_DELEGATION_SPAWN,
  type DelegationBatchRecord,
  type DelegationRecord,
  type DelegationSpawnInput,
  type SpawnBatchInput,
} from '@neusym/contract-delegation';
import { isTaskCreateRefusal, type CreateTaskInput, type TaskRecord } from '@neusym/contract-tasks';
import { toolRefusal } from '@neusym/contract-tools';
import { casRetryDelay, isCasConflict } from '@neusym/lib-kit-helpers';
import { stableHash, type ContextItem, type RuntimeContext, type WriteOp } from '@neusym/sdk';
import {
  BATCHES_COLLECTION,
  DELEGATION_KIT,
  DELEGATION_TAINT_CONTEXT_KIND,
  DELEGATIONS_COLLECTION,
  MAX_CAS_RETRIES,
} from './constants.js';
import { requireNonEmptyString, stripEphemeralForHash, validateBatchItem } from './helpers.js';
import { finalizeChildDelegations } from './lifecycle.js';
import type { BatchItem, DelegationRuntime, InternalSpawnBatchResult } from './types.js';

/** The tainted marker a tainted parent puts on each child task (every executor reads it). */
export const delegationTaintItem = (ctx: RuntimeContext, parentTaskId: string): ContextItem => ({
  id: `delegation-taint:${parentTaskId}`,
  source: 'delegation:parent',
  tenantId: ctx.tenantId,
  kind: DELEGATION_TAINT_CONTEXT_KIND,
  content: 'Parent task context was tainted.',
  tainted: true,
});

/** The `createTask` input for one batch item (the pre-write check and Phase B use the same one). */
export const childCreateInput = (
  ctx: RuntimeContext,
  parentTask: TaskRecord,
  item: BatchItem,
  childTaskId: string,
  inheritedScopeId: string,
  parentTainted: boolean
): CreateTaskInput => {
  const childContextItems = [...(item.contextItems ?? [])];
  const marker = delegationTaintItem(ctx, parentTask.id);
  if (parentTainted && !childContextItems.some((c) => c.id === marker.id)) {
    childContextItems.push(marker);
  }
  return {
    id: childTaskId,
    prompt: item.prompt,
    ...(childContextItems.length > 0 ? { contextItems: childContextItems } : {}),
    ...(parentTask.goalId !== undefined ? { goalId: parentTask.goalId } : {}),
    scopeId: inheritedScopeId,
    ...(item.outputSchema !== undefined ? { outputSchema: item.outputSchema } : {}),
    ...(item.agentDefId !== undefined ? { agentDefId: item.agentDefId } : {}),
    ...(item.agentDefName !== undefined ? { agentDefName: item.agentDefName } : {}),
    ...(item.workerRole !== undefined ? { workerRole: item.workerRole } : {}),
    ...(item.procedureInput !== undefined ? { procedureInput: item.procedureInput } : {}),
    ...(parentTask.evalTrial !== undefined ? { evalTrial: parentTask.evalTrial } : {}),
  };
};

/**
 * Completes Phase B of a `dispatching` batch: creates any missing child tasks with their fixed
 * deterministic ids and flips the batch record to `dispatched` (dropping stored `items`).
 */
export const finishBatch = async (
  rt: DelegationRuntime,
  ctx: RuntimeContext,
  initialBatch: DelegationBatchRecord,
  knownParent?: TaskRecord
): Promise<{ readonly batch: DelegationBatchRecord; readonly childTasks: readonly TaskRecord[] }> => {
  const { handles, tasks } = rt;
  const store = handles.storeFor(ctx);
  let batch = initialBatch;
  const childTasks: TaskRecord[] = [];

  if (batch.status === 'dispatching') {
    const parentTask = knownParent ?? (await tasks.getTask(ctx, batch.parentTaskId));
    if (!parentTask) {
      throw toolRefusal('PARENT_TASK_NOT_FOUND', `Parent task "${batch.parentTaskId}" not found.`);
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
            await finalizeChildDelegations(rt, ctx, childTaskId, undefined, { code: err.code, reason: err.message });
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
export const finishDispatchingBatchesForParent = async (
  rt: DelegationRuntime,
  ctx: RuntimeContext,
  parentTaskId: string,
  knownParent?: TaskRecord
): Promise<void> => {
  const { handles } = rt;
  const store = handles.storeFor(ctx);
  const docs = await store.query<DelegationBatchRecord>(BATCHES_COLLECTION, {
    index: 'by_parent',
    values: [parentTaskId],
  });
  for (const doc of docs) {
    if (doc.data.status === 'dispatching') {
      await finishBatch(rt, ctx, doc.data, knownParent);
    }
  }
};

export const loadDelegationsInOrder = async (
  rt: DelegationRuntime,
  ctx: RuntimeContext,
  ids: readonly string[]
): Promise<DelegationRecord[]> => {
  const { handles } = rt;
  const store = handles.storeFor(ctx);
  const out: DelegationRecord[] = [];
  for (const id of ids) {
    const doc = await store.get<DelegationRecord>(DELEGATIONS_COLLECTION, id);
    if (doc) out.push(doc.data);
  }
  return out;
};

export const spawnBatchInternal = async (
  rt: DelegationRuntime,
  ctx: RuntimeContext,
  input: SpawnBatchInput
): Promise<InternalSpawnBatchResult> => {
  const { handles, tasks, maxDepth, maxBatchSize } = rt;
  const parentTaskId = requireNonEmptyString(input.parentTaskId, 'parentTaskId');
  if (!Array.isArray(input.items) || input.items.length === 0) {
    throw toolRefusal('INVALID_DELEGATION_BATCH', 'Batch requires at least one delegation item.');
  }
  if (input.items.length > maxBatchSize) {
    throw toolRefusal(
      'INVALID_DELEGATION_BATCH',
      `Batch size ${input.items.length} exceeds maxBatchSize (${maxBatchSize}).`
    );
  }
  const normalizedItems: BatchItem[] = input.items.map((item, idx) => validateBatchItem(item, idx));

  const parentTask = await tasks.getTask(ctx, parentTaskId);
  if (!parentTask) {
    throw toolRefusal('PARENT_TASK_NOT_FOUND', `Parent task "${parentTaskId}" not found.`);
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
    const { batch, childTasks } = await finishBatch(rt, ctx, existingBatchDoc.data, parentTask);
    const delegations = await loadDelegationsInOrder(rt, ctx, batch.delegationIds);
    return { admitted: true, batch, delegations, childTasks };
  }

  // Finish any earlier `dispatching` batches for this parent before creating a new one.
  await finishDispatchingBatchesForParent(rt, ctx, parentTask.id, parentTask);

  // 3. Guards & depth check: check every item BEFORE anything is written.
  const parentLinks = await store.query<DelegationRecord>(DELEGATIONS_COLLECTION, {
    index: 'by_child',
    values: [parentTask.id],
  });
  const depth = (parentLinks[0]?.data.depth ?? 0) + 1;
  // Whatever an isolated reader delegates is an isolated reader too: it cannot hand its untrusted
  // context to a child that may write.
  const parentIsReader = parentLinks.some((l) => l.data.isolatedReader === true);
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
      ...(item.isolatedReader === true || parentIsReader ? { isolatedReader: true } : {}),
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
  const { batch, childTasks } = await finishBatch(rt, ctx, committedBatch, parentTask);
  const finalDelegations = await loadDelegationsInOrder(rt, ctx, batch.delegationIds);
  return { admitted: true, batch, delegations: finalDelegations, childTasks };
};
