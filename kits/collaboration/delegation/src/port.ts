import {
  CODE_DELEGATION_NOT_OWNED,
  DISPUTE_SIGNAL_KIND,
  EVENT_DELEGATION_DISPUTE_OPENED,
  type DelegationBarrierRecord,
  type DelegationBatchRecord,
  type DelegationDisputeOpenedPayload,
  type DelegationPort,
  type DelegationPosition,
  type DelegationRecord,
  type DisputeRecord,
  type ListDelegationsOptions,
  type RaiseDisputeInput,
  type ResolveDisputeInput,
  type SpawnBatchInput,
  type SpawnDelegationInput,
  type SpawnDelegationResult,
} from '@neusym/contract-delegation';
import { CODE_TASK_NOT_FOUND, EVENT_SIGNAL_RESOLVED, type SignalResolvedPayload } from '@neusym/contract-tasks';
import { toolRefusal } from '@neusym/contract-tools';
import { casRetryDelay, isCasConflict } from '@neusym/lib-kit-helpers';
import { compareText, stableHash, type RuntimeContext } from '@neusym/sdk';
import { finishDispatchingBatchesForParent, loadDelegationsInOrder, spawnBatchInternal } from './batches.js';
import {
  BARRIER_TIMER_PREFIX,
  BARRIERS_COLLECTION,
  DELEGATION_KIT,
  DELEGATIONS_COLLECTION,
  DISPUTE_TIMER_PREFIX,
  DISPUTES_COLLECTION,
  MAX_CAS_RETRIES,
  SIGNAL_WAITING,
} from './constants.js';
import { codedError, evaluateBarrier, requireNonEmptyString } from './helpers.js';
import { haltSiblingBestEffort } from './lifecycle.js';
import { resolveWaitTimeoutMs, scheduleDeadline } from './timeouts.js';
import type { DelegationRuntime } from './types.js';

export function createDelegationPort(rt: DelegationRuntime): DelegationPort {
  const { handles, tasks, defaultArbiterId } = rt;
  const delegationPort: DelegationPort = {
    async spawn(ctx: RuntimeContext, input: SpawnDelegationInput): Promise<SpawnDelegationResult> {
      const { parentTaskId, batchKey, ...item } = input;
      const res = await spawnBatchInternal(rt, ctx, {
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
      const res = await spawnBatchInternal(rt, ctx, input);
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
      input: { readonly delegationIds: readonly string[]; readonly mode: 'all' | 'any'; readonly timeoutMs?: number }
    ): Promise<{ readonly barrier: DelegationBarrierRecord; readonly delegations: readonly DelegationRecord[] }> {
      if (!Array.isArray(input.delegationIds) || input.delegationIds.length === 0) {
        throw toolRefusal('INVALID_DELEGATION_BARRIER', 'awaitDelegations requires a non-empty delegationIds array.');
      }
      if (input.mode !== 'all' && input.mode !== 'any') {
        throw toolRefusal('INVALID_DELEGATION_BARRIER', `Barrier mode must be "all" or "any", got "${String(input.mode)}".`);
      }
      const cleanedIds = input.delegationIds.map((id) =>
        requireNonEmptyString(id, 'delegationIds[]', 'INVALID_DELEGATION_BARRIER')
      );
      const sortedIds = [...new Set(cleanedIds)].sort(compareText);
      const timeoutMs = resolveWaitTimeoutMs(rt, input.timeoutMs);

      const callerTaskId = ctx.taskId;
      const store = handles.storeFor(ctx);

      // 1. Ownership check: every delegation must exist and belong to ctx.taskId.
      const initialRecords: DelegationRecord[] = [];
      for (const id of sortedIds) {
        const doc = await store.get<DelegationRecord>(DELEGATIONS_COLLECTION, id);
        if (!doc || !callerTaskId || doc.data.parentTaskId !== callerTaskId) {
          throw toolRefusal(
            CODE_DELEGATION_NOT_OWNED,
            `Delegation "${id}" does not belong to task "${callerTaskId ?? '(none)'}".`
          );
        }
        initialRecords.push(doc.data);
      }
      const parentTaskId = callerTaskId!;

      // 2. Finish any dispatching batches for this parent before waiting.
      await finishDispatchingBatchesForParent(rt, ctx, parentTaskId);

      // 3. Create waiting barrier if absent.
      const barrierId = `bar_${stableHash([parentTaskId, input.mode, sortedIds])}`;
      const existingBarrier = await store.get<DelegationBarrierRecord>(BARRIERS_COLLECTION, barrierId);
      if (!existingBarrier) {
        // The deadline's timer is scheduled before the barrier is written: a deadline that cannot
        // be kept refuses the wait instead of being stored and never firing.
        // (A set that has already settled needs no deadline.)
        const expiresAtMs =
          timeoutMs !== undefined && evaluateBarrier(input.mode, initialRecords) === undefined
            ? ctx.nowMs() + timeoutMs
            : undefined;
        if (expiresAtMs !== undefined) {
          await scheduleDeadline(rt, ctx, `${BARRIER_TIMER_PREFIX}${barrierId}`, expiresAtMs, 'delegation-wait');
        }
        const createdBarrier: DelegationBarrierRecord = {
          id: barrierId,
          tenantId: ctx.tenantId,
          parentTaskId,
          mode: input.mode,
          delegationIds: sortedIds,
          status: 'waiting',
          createdAt: ctx.nowIso(),
          ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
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
      const freshRecords = await loadDelegationsInOrder(rt, ctx, sortedIds);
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
              await haltSiblingBestEffort(rt, ctx, rec.childTaskId);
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
        throw codedError(CODE_TASK_NOT_FOUND, `Task "${taskId}" not found.`);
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
      // The expiry timer is scheduled before the dispute is written, and a deadline that cannot be
      // scheduled refuses the dispute: a stored expiry nothing fires would leave a parked task
      // waiting on the arbiter alone. (A timer whose dispute never got written finds nothing.)
      if (dispute.expiresAtMs !== undefined) {
        await scheduleDeadline(rt, ctx, `${DISPUTE_TIMER_PREFIX}${dispute.id}`, dispute.expiresAtMs, 'dispute-timeout');
      }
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
  return delegationPort;
}
