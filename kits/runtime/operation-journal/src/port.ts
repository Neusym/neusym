import { NOTIFIER_PORT, type NotifierKitPort } from '@neusym/contract-notifier';
import {
  CODE_INVALID_RECONCILE_STATUS,
  CODE_OPERATION_ALREADY_TERMINAL,
  CODE_OPERATION_NOT_FOUND,
  CODE_OPERATION_OUTCOME_UNKNOWN,
  EVENT_OPERATION_CHANGED,
  type ListOperationsFilter,
  type OperationChangedPayload,
  type OperationRecord,
  type OperationsPort,
  type ReconcileOperationInput,
  type SweepUnknownOptions,
  type SweepUnknownResult,
} from '@neusym/contract-operations';
import { REDACTOR_PORT, type RedactorPort } from '@neusym/contract-redactor';
import { EVENT_SIGNAL_RESOLVED, type SignalResolvedPayload } from '@neusym/contract-tasks';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import type { RuntimeContext } from '@neusym/sdk';
import { OPERATION_JOURNAL_KIT, OPERATION_SIGNAL_KIND, OPERATIONS_COLLECTION } from './constants.js';
import { findOperationDoc, isCasConflict, opDocId, untrustedReconciledResult } from './helpers.js';
import { probeOperationOnce } from './probe.js';
import type { OperationJournalRuntime } from './types.js';

export function createOperationsPort(rt: OperationJournalRuntime): OperationsPort {
  const { handles, maxProbeAttempts } = rt;
  const operationsPort: OperationsPort = {
    async getByOpKey(ctx: RuntimeContext, opKey: string): Promise<OperationRecord | undefined> {
      const doc = await findOperationDoc(handles.storeFor(ctx), opKey);
      return doc?.data;
    },

    async listOperations(
      ctx: RuntimeContext,
      filter?: ListOperationsFilter
    ): Promise<readonly OperationRecord[]> {
      const store = handles.storeFor(ctx);
      const docs =
        filter?.taskId !== undefined
          ? await store.query<OperationRecord>(OPERATIONS_COLLECTION, {
              index: 'by_task',
              values: [filter.taskId],
            })
          : filter?.status !== undefined
            ? await store.query<OperationRecord>(OPERATIONS_COLLECTION, {
                index: 'by_status',
                values: [filter.status],
              })
            : await store.query<OperationRecord>(OPERATIONS_COLLECTION, {
                index: 'by_tenant',
                values: [ctx.tenantId],
              });

      return docs
        .map((d) => d.data)
        .filter((op) => {
          if (filter?.taskId !== undefined && op.taskId !== filter.taskId) return false;
          if (filter?.status !== undefined && op.status !== filter.status) return false;
          return true;
        });
    },

    async reconcileOperation(
      ctx: RuntimeContext,
      opKey: string,
      input: ReconcileOperationInput
    ): Promise<OperationRecord> {
      if (input.status !== 'CONFIRMED' && input.status !== 'REJECTED') {
        throw Object.assign(
          new Error(`Reconciliation status must be "CONFIRMED" or "REJECTED", got "${String(input.status)}".`),
          { code: CODE_INVALID_RECONCILE_STATUS }
        );
      }
      const store = handles.storeFor(ctx);
      const secrets = handles.getPort<RedactorPort>(REDACTOR_PORT);
      const redactedResult =
        input.result !== undefined && secrets
          ? (secrets.redactValue(ctx, input.result) as Readonly<Record<string, unknown>>)
          : input.result;
      const safeResult =
        redactedResult !== undefined || input.status === 'CONFIRMED'
          ? untrustedReconciledResult(redactedResult, opKey)
          : undefined;
      const safeErrorMessage =
        input.errorMessage !== undefined
          ? secrets
            ? secrets.redactText(ctx, input.errorMessage)
            : input.errorMessage
          : undefined;
      const safeNote =
        input.note !== undefined ? (secrets ? secrets.redactText(ctx, input.note) : input.note) : undefined;
      // A record an older journal wrote keeps its id: it is updated where it is.
      const docId = (await findOperationDoc(store, opKey))?.id ?? opDocId(opKey);
      for (let attempt = 0; attempt < 5; attempt++) {
        const existing = await store.get<OperationRecord>(OPERATIONS_COLLECTION, docId);
        if (!existing) {
          throw Object.assign(new Error(`Operation "${opKey}" was not found.`), { code: CODE_OPERATION_NOT_FOUND });
        }
        if (existing.data.status === 'CONFIRMED' || existing.data.status === 'REJECTED') {
          throw Object.assign(
            new Error(
              `Operation "${opKey}" is already terminal ("${existing.data.status}") and cannot be reconciled again.`
            ),
            { code: CODE_OPERATION_ALREADY_TERMINAL }
          );
        }
        const now = ctx.nowIso();
        const updated: OperationRecord = {
          ...existing.data,
          status: input.status,
          ...(safeResult !== undefined ? { result: safeResult } : {}),
          ...(input.errorCode !== undefined ? { errorCode: input.errorCode } : {}),
          ...(safeErrorMessage !== undefined ? { errorMessage: safeErrorMessage } : {}),
          ...(ctx.actorId !== undefined ? { reconciledBy: ctx.actorId } : {}),
          ...(safeNote !== undefined ? { reconciledNote: safeNote } : {}),
          reconciledSource: 'human',
          reconciledAt: now,
          updatedAt: now,
        };
        const payload: OperationChangedPayload = {
          opKey: updated.opKey,
          status: updated.status,
          previousStatus: existing.data.status,
          toolName: updated.toolName,
          ...(updated.taskId !== undefined ? { taskId: updated.taskId } : {}),
          ...(updated.runId !== undefined ? { runId: updated.runId } : {}),
        };
        const sigPayload: SignalResolvedPayload = {
          kind: OPERATION_SIGNAL_KIND,
          ref: updated.opKey,
          ...(updated.taskId !== undefined ? { taskId: updated.taskId } : {}),
          outcome: updated.status,
        };
        try {
          await store.commit({
            writes: [
              {
                kind: 'put',
                collection: OPERATIONS_COLLECTION,
                id: docId,
                data: updated as unknown as Record<string, unknown>,
                expectedVersion: existing.version,
              },
            ],
            events: [
              {
                type: EVENT_OPERATION_CHANGED,
                source: OPERATION_JOURNAL_KIT.id,
                traceId: ctx.traceId,
                payload,
              },
              {
                type: EVENT_SIGNAL_RESOLVED,
                source: OPERATION_JOURNAL_KIT.id,
                traceId: ctx.traceId,
                payload: sigPayload,
              },
            ],
          });
          return updated;
        } catch (err) {
          if (isCasConflict(err)) continue;
          throw err;
        }
      }
      throw new Error(`Failed to reconcile operation "${opKey}" after repeated concurrent updates.`);
    },

    async sweepUnknown(ctx: RuntimeContext, options?: SweepUnknownOptions): Promise<SweepUnknownResult> {
      const store = handles.storeFor(ctx);
      const tools = handles.getPort<ToolsPort>(TOOLS_PORT);
      const notifier = handles.getPort<NotifierKitPort>(NOTIFIER_PORT);
      const limit = Math.max(1, Math.floor(options?.limit ?? 50));
      const stale = await promoteStalePrepared(rt, ctx, limit, tools, notifier);
      if (!tools?.probeOperation) {
        return { scanned: 0, confirmed: 0, rejected: 0, pending: 0, escalated: stale.escalated, promoted: stale.promoted };
      }

      const nowMs = ctx.nowMs();
      const unknownDocs = await store.query<OperationRecord>(OPERATIONS_COLLECTION, {
        index: 'by_status',
        values: ['UNKNOWN'],
      });
      const due = unknownDocs
        .filter((doc) => {
          const op = doc.data;
          if ((op.probeAttempts ?? 0) >= maxProbeAttempts) return false;
          if (op.nextProbeAtMs !== undefined && op.nextProbeAtMs > nowMs) return false;
          const desc = tools.getTool(op.toolName);
          return desc?.supportsProbe === true;
        })
        .slice(0, limit);

      let scanned = 0;
      let confirmed = 0;
      let rejected = 0;
      let pending = 0;
      let escalated = stale.escalated;

      for (const candidate of due) {
        scanned++;
        const outcome = await probeOperationOnce(rt, ctx, candidate);
        if (outcome === 'confirmed') confirmed++;
        else if (outcome === 'rejected') rejected++;
        else if (outcome === 'pending' || outcome === 'escalated') {
          pending++;
          if (outcome === 'escalated') escalated++;
        }
      }

      return { scanned, confirmed, rejected, pending, escalated, promoted: stale.promoted };
    },
  };
  return operationsPort;
}

/**
 * Marks `UNKNOWN` each write left `PREPARED` for `preparedStaleMs` or more: the process running it
 * stopped, or it could not save the outcome. Nothing else would ever move such a record, and it
 * blocks its opKey and its task's completion. A tool that can be probed is then probed by the same
 * sweep; any other is escalated to a person at once, since no probe will settle it. A call still
 * running when this happens saves its outcome over the mark when it returns (`saveOutcome`).
 */
async function promoteStalePrepared(
  rt: OperationJournalRuntime,
  ctx: RuntimeContext,
  limit: number,
  tools: ToolsPort | undefined,
  notifier: NotifierKitPort | undefined
): Promise<{ readonly promoted: number; readonly escalated: number }> {
  const store = rt.handles.storeFor(ctx);
  const nowMs = ctx.nowMs();
  const preparedDocs = await store.query<OperationRecord>(OPERATIONS_COLLECTION, {
    index: 'by_status',
    values: ['PREPARED'],
  });
  const stale = preparedDocs
    .filter((doc) => {
      const at = Date.parse(doc.data.updatedAt);
      return Number.isFinite(at) && nowMs - at >= rt.preparedStaleMs;
    })
    .slice(0, limit);
  let promoted = 0;
  let escalated = 0;
  for (const doc of stale) {
    const op = doc.data;
    const nowIso = ctx.nowIso();
    const probeable = tools?.probeOperation !== undefined && tools.getTool(op.toolName)?.supportsProbe === true;
    const reason = `The write stayed PREPARED for ${rt.preparedStaleMs} ms or more: the process running it stopped or could not save its outcome.`;
    const unknown: OperationRecord = {
      ...op,
      status: 'UNKNOWN',
      errorCode: CODE_OPERATION_OUTCOME_UNKNOWN,
      errorMessage: reason,
      probeAttempts: 0,
      nextProbeAtMs: nowMs,
      ...(probeable ? {} : { escalatedAt: nowIso }),
      updatedAt: nowIso,
    };
    const payload: OperationChangedPayload = {
      opKey: op.opKey,
      status: 'UNKNOWN',
      previousStatus: 'PREPARED',
      toolName: op.toolName,
      ...(op.taskId !== undefined ? { taskId: op.taskId } : {}),
      ...(op.runId !== undefined ? { runId: op.runId } : {}),
    };
    try {
      await store.commit({
        writes: [
          {
            kind: 'put',
            collection: OPERATIONS_COLLECTION,
            id: doc.id,
            data: unknown as unknown as Record<string, unknown>,
            expectedVersion: doc.version,
          },
        ],
        events: [{ type: EVENT_OPERATION_CHANGED, source: OPERATION_JOURNAL_KIT.id, traceId: ctx.traceId, payload }],
      });
    } catch (err) {
      // The call saved its outcome (or a person settled it) in between.
      if (isCasConflict(err)) continue;
      throw err;
    }
    promoted++;
    if (!probeable) {
      escalated++;
      if (notifier) {
        await notifier.notify(ctx, {
          id: `op:${op.opKey}:stale-prepared`,
          tenantId: ctx.tenantId,
          kind: 'reconciliation_needed',
          ref: op.opKey,
          title: `Operation "${op.opKey}" requires manual reconciliation`,
          summary: `${reason} "${op.toolName}" cannot be probed, so check its target and reconcile the operation.`,
          ...(op.taskId !== undefined ? { taskId: op.taskId } : {}),
          ...(op.goalId !== undefined ? { goalId: op.goalId } : {}),
        });
      }
    }
  }
  return { promoted, escalated };
}
