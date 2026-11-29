import {
  EVENT_OPERATION_CHANGED,
  operationParamsHash,
  type OperationChangedPayload,
  type OperationRecord,
  type OperationStatus,
} from '@nsym/contract-operations';
import { SCHEDULER_PORT, type SchedulerPort } from '@nsym/contract-scheduler';
import { SECRETS_PORT, type SecretsPort } from '@nsym/contract-secrets';
import { isActionNotStarted, TOOLS_PORT, type ActionExecuteInput, type ActionExecuteOutput, type ToolsPort } from '@nsym/contract-tools';
import { stableHash, type KitInstance, type RuntimeContext } from '@nsym/sdk';
import { OPERATION_JOURNAL_KIT, OPERATIONS_COLLECTION } from './constants.js';
import { isCasConflict, isDefinitiveRejection, isWriteEffect, opDocId, resolveExistingOperation } from './helpers.js';
import type { OperationJournalRuntime } from './types.js';

export function createOperationJournalIntercepts(rt: OperationJournalRuntime): NonNullable<KitInstance['intercepts']> {
  const { handles } = rt;
  return {
    'journal-intent': async (
      ctx: RuntimeContext,
      input: ActionExecuteInput,
      next
    ): Promise<ActionExecuteOutput> => {
      // Only external writes (`execute` / `commit`) are journaled
      if (!isWriteEffect(input.effect)) {
        return next(ctx, input);
      }

      if (input.opKey !== undefined && (typeof input.opKey !== 'string' || input.opKey.trim().length === 0)) {
        throw Object.assign(new Error('Operation key (opKey) must be a non-empty string when provided.'), {
          code: 'INVALID_OP_KEY',
        });
      }
      const store = handles.storeFor(ctx);
      const secrets = handles.getPort<SecretsPort>(SECRETS_PORT);
      const paramsHash = operationParamsHash(input.toolName, input.args);
      const opKey =
        input.opKey ??
        `auto:${stableHash([ctx.taskId ?? '', ctx.runId ?? '', input.toolName, paramsHash]).slice(0, 16)}`;
      const docId = opDocId(opKey);

      // 1. Check for existing journal record (idempotency replay / param-mismatch / unknown guard)
      const existing = await store.get<OperationRecord>(OPERATIONS_COLLECTION, docId);
      if (existing) {
        return resolveExistingOperation(existing.data, input.toolName, paramsHash);
      }

      // 2. Write-ahead PREPARED intent BEFORE invoking external connector
      const now = ctx.nowIso();
      const safeArgs = secrets
        ? (secrets.redactValue(ctx, input.args) as Readonly<Record<string, unknown>>)
        : input.args;
      const prepared: OperationRecord = {
        id: docId,
        opKey,
        tenantId: ctx.tenantId,
        toolName: input.toolName,
        effect: input.effect,
        paramsHash,
        args: safeArgs,
        status: 'PREPARED',
        ...(ctx.taskId !== undefined ? { taskId: ctx.taskId } : {}),
        ...(ctx.runId !== undefined ? { runId: ctx.runId } : {}),
        ...(input.goalId !== undefined ? { goalId: input.goalId } : {}),
        createdAt: now,
        updatedAt: now,
      };
      const preparedPayload: OperationChangedPayload = {
        opKey,
        status: 'PREPARED',
        toolName: input.toolName,
        ...(ctx.taskId !== undefined ? { taskId: ctx.taskId } : {}),
        ...(ctx.runId !== undefined ? { runId: ctx.runId } : {}),
      };

      let preparedVersion = 1;
      try {
        await store.commit({
          writes: [
            {
              kind: 'put',
              collection: OPERATIONS_COLLECTION,
              id: docId,
              data: prepared as unknown as Record<string, unknown>,
              expectedVersion: 0,
            },
          ],
          events: [
            {
              type: EVENT_OPERATION_CHANGED,
              source: OPERATION_JOURNAL_KIT.id,
              traceId: ctx.traceId,
              payload: preparedPayload,
            },
          ],
        });
      } catch (err) {
        if (isCasConflict(err)) {
          const raced = await store.get<OperationRecord>(OPERATIONS_COLLECTION, docId);
          if (raced) {
            return resolveExistingOperation(raced.data, input.toolName, paramsHash);
          }
        }
        throw err;
      }
      // A record created again after an earlier one was dropped continues its version (store@1,
      // review #32), so the version is read back rather than assumed to be 1.
      preparedVersion = (await store.get<OperationRecord>(OPERATIONS_COLLECTION, docId))?.version ?? preparedVersion;

      // 3. Execute external action and persist CONFIRMED, REJECTED, or UNKNOWN outcome
      //    Redact any echoed leased secrets BEFORE persisting results or errors to the store.
      let rawResult: ActionExecuteOutput;
      try {
        rawResult = await next(ctx, input);
      } catch (err) {
        // review #45: a stage after this one refused before anything ran (an open circuit
        // breaker). The outcome is known, nothing happened, so drop the write-ahead record and
        // leave the opKey free for a later attempt instead of demanding reconciliation.
        if (isActionNotStarted(err)) {
          await store.commit({
            writes: [
              {
                kind: 'delete',
                collection: OPERATIONS_COLLECTION,
                id: docId,
                expectedVersion: preparedVersion,
              },
            ],
          });
          throw err;
        }
        const nextStatus: OperationStatus = isDefinitiveRejection(err) ? 'REJECTED' : 'UNKNOWN';
        const errCode =
          err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
            ? (err as { code: string }).code
            : nextStatus === 'REJECTED'
              ? 'OPERATION_REJECTED'
              : 'OPERATION_OUTCOME_UNKNOWN';
        const rawErrMsg = err instanceof Error ? err.message : String(err);
        const errMsg = secrets ? secrets.redactText(ctx, rawErrMsg) : rawErrMsg;
        const failedRec: OperationRecord = {
          ...prepared,
          status: nextStatus,
          errorCode: errCode,
          errorMessage: errMsg,
          ...(nextStatus === 'UNKNOWN' ? { probeAttempts: 0, nextProbeAtMs: ctx.nowMs() } : {}),
          updatedAt: ctx.nowIso(),
        };
        const failedPayload: OperationChangedPayload = {
          opKey,
          status: nextStatus,
          previousStatus: 'PREPARED',
          toolName: input.toolName,
          ...(ctx.taskId !== undefined ? { taskId: ctx.taskId } : {}),
          ...(ctx.runId !== undefined ? { runId: ctx.runId } : {}),
        };
        await store.commit({
          writes: [
            {
              kind: 'put',
              collection: OPERATIONS_COLLECTION,
              id: docId,
              data: failedRec as unknown as Record<string, unknown>,
              expectedVersion: preparedVersion,
            },
          ],
          events: [
            {
              type: EVENT_OPERATION_CHANGED,
              source: OPERATION_JOURNAL_KIT.id,
              traceId: ctx.traceId,
              payload: failedPayload,
            },
          ],
        });
        if (nextStatus === 'UNKNOWN') {
          const tools = handles.getPort<ToolsPort>(TOOLS_PORT);
          const scheduler = handles.getPort<SchedulerPort>(SCHEDULER_PORT);
          if (scheduler && tools?.getTool(input.toolName)?.supportsProbe) {
            await scheduler
              .scheduleTimer(ctx, {
                id: `op-probe:${opKey}:1`,
                delayMs: rt.probeBaseDelayMs,
                ...(ctx.taskId !== undefined ? { taskId: ctx.taskId } : {}),
                purpose: 'operation-probe',
              })
              .catch(() => undefined);
          }
        }
        throw err;
      }

      const safeResult = secrets
        ? (secrets.redactValue(ctx, rawResult) as ActionExecuteOutput)
        : rawResult;
      const confirmed: OperationRecord = {
        ...prepared,
        status: 'CONFIRMED',
        result: safeResult as unknown as Readonly<Record<string, unknown>>,
        updatedAt: ctx.nowIso(),
      };
      const confirmedPayload: OperationChangedPayload = {
        opKey,
        status: 'CONFIRMED',
        previousStatus: 'PREPARED',
        toolName: input.toolName,
        ...(ctx.taskId !== undefined ? { taskId: ctx.taskId } : {}),
        ...(ctx.runId !== undefined ? { runId: ctx.runId } : {}),
      };
      await store.commit({
        writes: [
          {
            kind: 'put',
            collection: OPERATIONS_COLLECTION,
            id: docId,
            data: confirmed as unknown as Record<string, unknown>,
            expectedVersion: preparedVersion,
          },
        ],
        events: [
          {
            type: EVENT_OPERATION_CHANGED,
            source: OPERATION_JOURNAL_KIT.id,
            traceId: ctx.traceId,
            payload: confirmedPayload,
          },
        ],
      });
      return safeResult;
    },
  };
}
