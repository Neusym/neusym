import {
  DELEGATION_BARRIER_WAIT_KIND,
  DELEGATION_SIGNAL_KIND,
  DISPUTE_SIGNAL_KIND,
  EVENT_DELEGATION_BARRIER_TIMED_OUT,
  HALT_DELEGATION_PARENT_ENDED,
  HALT_SIBLING_RESOLVED,
  type DelegationBarrierRecord,
  type DelegationBarrierTimedOutPayload,
  type DelegationRecord,
  type DelegationStatus,
  type DisputeRecord,
} from '@neusym/contract-delegation';
import { EVENT_SIGNAL_RESOLVED, isTerminalTaskStatus, type SignalResolvedPayload } from '@neusym/contract-tasks';
import { casRetryDelay, isCasConflict } from '@neusym/lib-kit-helpers';
import type { EventInput, RuntimeContext, WriteOp } from '@neusym/sdk';
import {
  BARRIERS_COLLECTION,
  DELEGATION_KIT,
  DELEGATIONS_COLLECTION,
  DISPUTES_COLLECTION,
  MAX_CAS_RETRIES,
} from './constants.js';
import { evaluateBarrier } from './helpers.js';
import type { DelegationRuntime } from './types.js';

/** Best-effort halt of a non-terminal delegated child task (a finished one is left alone). */
export const haltChildBestEffort = async (
  rt: DelegationRuntime,
  ctx: RuntimeContext,
  childTaskId: string,
  haltCode: string,
  haltReason: string
): Promise<void> => {
  const { tasks } = rt;
  try {
    const cur = await tasks.getTask(ctx, childTaskId);
    if (!cur || isTerminalTaskStatus(cur.status)) return;
    await tasks.transitionTask(ctx, childTaskId, 'halted', { haltCode, haltReason });
  } catch {
    // Tolerate races: the child may have transitioned to a terminal state concurrently.
  }
};

/**
 * Halts (`HALT_DELEGATION_PARENT_ENDED`) every still-active delegated child of a parent task that
 * ended without completing, reading the parent's records a page at a time.
 */
export const haltChildrenOfEndedParent = async (rt: DelegationRuntime, ctx: RuntimeContext, parentTaskId: string): Promise<void> => {
  const store = rt.handles.storeFor(ctx);
  let afterId: string | undefined;
  for (;;) {
    const docs = await store.query<DelegationRecord>(DELEGATIONS_COLLECTION, {
      index: 'by_parent',
      values: [parentTaskId],
      ...(afterId !== undefined ? { afterId } : {}),
      limit: 100,
    });
    for (const doc of docs) {
      if (doc.data.status !== 'active') continue;
      await haltChildBestEffort(
        rt,
        ctx,
        doc.data.childTaskId,
        HALT_DELEGATION_PARENT_ENDED,
        `Parent task "${parentTaskId}" ended without completing; nobody is left to use this delegation's result.`
      );
    }
    if (docs.length < 100) return;
    afterId = docs[docs.length - 1]!.id;
  }
};

/** Best-effort halt of a non-terminal sibling task when an `any` barrier resolves first_completed. */
export const haltSiblingBestEffort = (rt: DelegationRuntime, ctx: RuntimeContext, childTaskId: string): Promise<void> =>
  haltChildBestEffort(rt, ctx, childTaskId, HALT_SIBLING_RESOLVED, 'A sibling delegation in the same any-barrier completed first.');

/**
 * Finalizes active delegation records for `childTaskId` AND resolves any newly satisfied
 * waiting barriers in the SAME atomic commit (emitting `signal.resolved` for each).
 * Also safe on redelivery: if the delegation is already finalized, still checks waiting barriers.
 */
export const finalizeChildDelegations = async (
  rt: DelegationRuntime,
  ctx: RuntimeContext,
  childTaskId: string,
  eventHaltCode?: string,
  /** Set when the child task was refused and will never exist: the delegation fails with this code. */
  refusal?: { readonly code: string; readonly reason: string }
): Promise<void> => {
  const { handles, tasks } = rt;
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
      await haltSiblingBestEffort(rt, ctx, siblingChildId);
    }
  }
};

/** Resolves an open dispute automatically when its expiry timer fires (no arbiter check). */
export const resolveDisputeOnTimeout = async (rt: DelegationRuntime, ctx: RuntimeContext, disputeId: string): Promise<void> => {
  const { handles } = rt;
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
