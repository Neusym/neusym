import {
  CODE_INVALID_OP_KEY,
  CODE_OPERATION_IN_FLIGHT,
  CODE_OPERATION_OUTCOME_UNKNOWN,
  CODE_OPERATION_PARAMS_MISMATCH,
  operationParamsHash,
  type OperationRecord,
} from '@neusym/contract-operations';
import { COMPLETION_NEEDS_RECONCILIATION, type TaskCompleteInput } from '@neusym/contract-tasks';
import { AUTO_OP_KEY_PREFIX, type ActionAuthorizeInput } from '@neusym/contract-tools';
import type { KitInstance } from '@neusym/sdk';
import { CODE_BUSINESS_OP_KEY_REQUIRED, OPERATIONS_COLLECTION } from './constants.js';
import { findOperationDoc, isWriteEffect } from './helpers.js';
import type { OperationJournalRuntime } from './types.js';

export function createOperationJournalGuards(rt: OperationJournalRuntime): NonNullable<KitInstance['guards']> {
  return {
    'restore-and-param-guard': async ({ store }, proposal: ActionAuthorizeInput) => {
      // 1. Restore-mode lock: after backup restore, block all non-read actions until reconciled (v5-21)
      if (proposal.effect !== 'read') {
        const recoveryMode = await store.getRecoveryMode();
        if (recoveryMode === 'restore') {
          return {
            decision: 'deny',
            code: 'RESTORE_MODE_BLOCKED',
            reason: `Store is in restore recovery mode; "${proposal.toolName}" (${proposal.effect}) is blocked until reconciled.`,
          };
        }
      }

      // 2. A workspace that requires business keys refuses a write keyed only by the call itself.
      if (
        rt.requireBusinessOpKeyOnWrite &&
        isWriteEffect(proposal.effect) &&
        (proposal.opKey === undefined || proposal.opKey.startsWith(AUTO_OP_KEY_PREFIX))
      ) {
        return {
          decision: 'deny',
          code: CODE_BUSINESS_OP_KEY_REQUIRED,
          reason: `"${proposal.toolName}" (${proposal.effect}) has no business operation key: give the call an opKey, or the tool opKeyFields.`,
        };
      }

      // 3. Operation-key parameter match & unresolved-outcome guard for external writes (v5-15)
      if (isWriteEffect(proposal.effect) && proposal.opKey !== undefined) {
        if (typeof proposal.opKey !== 'string' || proposal.opKey.trim().length === 0) {
          return {
            decision: 'deny',
            code: CODE_INVALID_OP_KEY,
            reason: 'Operation key (opKey) must be a non-empty string when provided.',
          };
        }
        const existing = await findOperationDoc(store, proposal.opKey);
        if (existing) {
          const paramsHash = operationParamsHash(proposal.toolName, proposal.args);
          if (existing.data.toolName !== proposal.toolName || existing.data.paramsHash !== paramsHash) {
            return {
              decision: 'deny',
              code: CODE_OPERATION_PARAMS_MISMATCH,
              reason: `Operation key "${proposal.opKey}" cannot be reused with different tool or parameters.`,
            };
          }
          if (existing.data.status === 'UNKNOWN') {
            return {
              decision: 'deny',
              code: CODE_OPERATION_OUTCOME_UNKNOWN,
              reason: `Operation "${proposal.opKey}" has UNKNOWN outcome and must be reconciled before retrying.`,
            };
          }
          if (existing.data.status === 'PREPARED') {
            return {
              decision: 'deny',
              code: CODE_OPERATION_IN_FLIGHT,
              reason: `Operation "${proposal.opKey}" is currently PREPARED/in-flight and must be reconciled before retrying.`,
            };
          }
        }
      }

      return { decision: 'abstain' };
    },

    'no-open-operations': async ({ store }, input: TaskCompleteInput) => {
      const ops = await store.query<OperationRecord>(OPERATIONS_COLLECTION, {
        index: 'by_task',
        values: [input.taskId],
      });
      const open = ops.find((d) => d.data.status === 'UNKNOWN' || d.data.status === 'PREPARED');
      if (open) {
        return {
          decision: 'deny',
          code: COMPLETION_NEEDS_RECONCILIATION,
          reason: `Task "${input.taskId}" has operation "${open.data.opKey}" in status "${open.data.status}" and must reconcile before completing.`,
        };
      }
      return { decision: 'abstain' };
    },
  };
}
