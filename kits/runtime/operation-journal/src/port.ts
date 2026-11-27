import {
  EVENT_OPERATION_CHANGED,
  type ListOperationsFilter,
  type OperationChangedPayload,
  type OperationRecord,
  type OperationsPort,
  type ReconcileOperationInput,
} from '@nsym/contract-operations';
import { SECRETS_PORT, type SecretsPort } from '@nsym/contract-secrets';
import type { RuntimeContext } from '@nsym/sdk';
import { OPERATION_JOURNAL_KIT, OPERATIONS_COLLECTION } from './constants.js';
import { isCasConflict, opDocId, untrustedReconciledResult } from './helpers.js';
import type { OperationJournalRuntime } from './types.js';

export function createOperationsPort(rt: OperationJournalRuntime): OperationsPort {
  const { handles } = rt;
  const operationsPort: OperationsPort = {
    async getByOpKey(ctx: RuntimeContext, opKey: string): Promise<OperationRecord | undefined> {
      const doc = await handles.storeFor(ctx).get<OperationRecord>(OPERATIONS_COLLECTION, opDocId(opKey));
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
          { code: 'INVALID_RECONCILE_STATUS' }
        );
      }
      const store = handles.storeFor(ctx);
      const secrets = handles.getPort<SecretsPort>(SECRETS_PORT);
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
      const docId = opDocId(opKey);
      for (let attempt = 0; attempt < 5; attempt++) {
        const existing = await store.get<OperationRecord>(OPERATIONS_COLLECTION, docId);
        if (!existing) {
          throw Object.assign(new Error(`Operation "${opKey}" was not found.`), { code: 'OPERATION_NOT_FOUND' });
        }
        if (existing.data.status === 'CONFIRMED' || existing.data.status === 'REJECTED') {
          throw Object.assign(
            new Error(
              `Operation "${opKey}" is already terminal ("${existing.data.status}") and cannot be reconciled again.`
            ),
            { code: 'OPERATION_ALREADY_TERMINAL' }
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
  };
  return operationsPort;
}
