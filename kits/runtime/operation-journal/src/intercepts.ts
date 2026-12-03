import {
  CODE_INVALID_OP_KEY,
  CODE_OPERATION_OUTCOME_UNKNOWN,
  CODE_OPERATION_REJECTED,
  EVENT_OPERATION_CHANGED,
  operationParamsHash,
  type OperationChangedPayload,
  type OperationRecord,
  type OperationStatus,
} from '@neusym/contract-operations';
import { SCHEDULER_PORT, type SchedulerPort } from '@neusym/contract-scheduler';
import { REDACTOR_PORT, type RedactorPort } from '@neusym/contract-redactor';
import { EVENT_SIGNAL_RESOLVED, type SignalResolvedPayload } from '@neusym/contract-tasks';
import {
  ACTION_OUTCOME_NOT_STARTED,
  AUTO_OP_KEY_PREFIX,
  CODE_SHADOW_SIDE_EFFECT_BLOCKED,
  isActionNotStarted,
  TOOLS_PORT,
  type ActionExecuteInput,
  type ActionExecuteOutput,
  type ToolsPort,
} from '@neusym/contract-tools';
import { stableHash, type KitInstance, type RuntimeContext, type TenantStoreView } from '@neusym/sdk';
import {
  CODE_BUSINESS_OP_KEY_REQUIRED,
  OPERATION_JOURNAL_KIT,
  OPERATION_SIGNAL_KIND,
  OPERATIONS_COLLECTION,
} from './constants.js';
import {
  findOperationDoc,
  isCasConflict,
  isDefinitiveRejection,
  isWriteEffect,
  opDocId,
  resolveExistingOperation,
} from './helpers.js';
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
      // A write outside live work is answered by a gate stage before this one (an eval replay's
      // recording, a simulation dry run). One that gets here would run live: it is refused, not
      // journaled, and marked not started so no stage before this one records an outcome for it.
      if ((ctx.mode ?? 'live') !== 'live') {
        throw Object.assign(
          new Error(
            `"${input.toolName}" (${input.effect}) is blocked in ${ctx.mode} mode: no stage answered the write, and it is never run or journaled outside live work.`
          ),
          { code: CODE_SHADOW_SIDE_EFFECT_BLOCKED, outcome: ACTION_OUTCOME_NOT_STARTED }
        );
      }

      if (input.opKey !== undefined && (typeof input.opKey !== 'string' || input.opKey.trim().length === 0)) {
        throw Object.assign(new Error('Operation key (opKey) must be a non-empty string when provided.'), {
          code: CODE_INVALID_OP_KEY,
        });
      }
      const store = handles.storeFor(ctx);
      const secrets = handles.getPort<RedactorPort>(REDACTOR_PORT);
      const paramsHash = operationParamsHash(input.toolName, input.args);
      // Without an opKey the key binds the write to the work it belongs to: the task run, or, outside
      // any task or run, the trace (one request), so separate requests making the same write are not
      // taken for retries of each other forever.
      const autoScope =
        ctx.taskId === undefined && ctx.runId === undefined ? ['trace', ctx.traceId] : [ctx.taskId ?? '', ctx.runId ?? ''];
      const opKey = input.opKey ?? `${AUTO_OP_KEY_PREFIX}${stableHash([...autoScope, input.toolName, paramsHash]).slice(0, 16)}`;
      // Also here, for a write that reached this stage without going through action.authorize.
      if (rt.requireBusinessOpKeyOnWrite && opKey.startsWith(AUTO_OP_KEY_PREFIX)) {
        throw Object.assign(
          new Error(`"${input.toolName}" (${input.effect}) has no business operation key: give the call an opKey, or the tool opKeyFields.`),
          { code: CODE_BUSINESS_OP_KEY_REQUIRED, outcome: ACTION_OUTCOME_NOT_STARTED }
        );
      }
      const docId = opDocId(opKey);

      // 1. Check for existing journal record (idempotency replay / param-mismatch / unknown guard)
      const existing = await findOperationDoc(store, opKey);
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
          await saveOutcome(ctx, store, docId, preparedVersion, 'drop');
          throw err;
        }
        const nextStatus: OperationStatus = isDefinitiveRejection(err) ? 'REJECTED' : 'UNKNOWN';
        const errCode =
          err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
            ? (err as { code: string }).code
            : nextStatus === 'REJECTED'
              ? CODE_OPERATION_REJECTED
              : CODE_OPERATION_OUTCOME_UNKNOWN;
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
        await saveOutcome(ctx, store, docId, preparedVersion, failedRec, failedPayload);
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
      await saveOutcome(ctx, store, docId, preparedVersion, confirmed, confirmedPayload);
      return safeResult;
    },
  };
}

/**
 * Saves what the call the intercept ran came to over its `PREPARED` record (`drop`: it never
 * started, so the record goes). If a sweep meanwhile took the write for lost (`PREPARED` past
 * `preparedStaleMs`) and marked it `UNKNOWN`, the outcome now known replaces that mark and wakes
 * what waits on it, as a probe would; a record a probe or a person already settled is left alone.
 */
async function saveOutcome(
  ctx: RuntimeContext,
  store: TenantStoreView,
  docId: string,
  preparedVersion: number,
  outcome: OperationRecord | 'drop',
  changed?: OperationChangedPayload
): Promise<void> {
  try {
    await store.commit({
      writes: [
        outcome === 'drop'
          ? { kind: 'delete', collection: OPERATIONS_COLLECTION, id: docId, expectedVersion: preparedVersion }
          : {
              kind: 'put',
              collection: OPERATIONS_COLLECTION,
              id: docId,
              data: outcome as unknown as Record<string, unknown>,
              expectedVersion: preparedVersion,
            },
      ],
      ...(changed !== undefined
        ? { events: [{ type: EVENT_OPERATION_CHANGED, source: OPERATION_JOURNAL_KIT.id, traceId: ctx.traceId, payload: changed }] }
        : {}),
    });
    return;
  } catch (err) {
    if (!isCasConflict(err)) throw err;
  }
  const current = await store.get<OperationRecord>(OPERATIONS_COLLECTION, docId);
  if (current?.data.status !== 'UNKNOWN') return;
  if (outcome !== 'drop' && outcome.status === 'UNKNOWN') return;
  if (outcome === 'drop') {
    await store
      .commit({ writes: [{ kind: 'delete', collection: OPERATIONS_COLLECTION, id: docId, expectedVersion: current.version }] })
      .catch((err: unknown) => {
        if (!isCasConflict(err)) throw err;
      });
    return;
  }
  const settled: OperationRecord = { ...outcome, updatedAt: ctx.nowIso() };
  const settledPayload: OperationChangedPayload = { ...changed!, previousStatus: 'UNKNOWN' };
  const signal: SignalResolvedPayload = {
    kind: OPERATION_SIGNAL_KIND,
    ref: settled.opKey,
    ...(settled.taskId !== undefined ? { taskId: settled.taskId } : {}),
    outcome: settled.status,
    byClock: true,
  };
  await store
    .commit({
      writes: [
        {
          kind: 'put',
          collection: OPERATIONS_COLLECTION,
          id: docId,
          data: settled as unknown as Record<string, unknown>,
          expectedVersion: current.version,
        },
      ],
      events: [
        { type: EVENT_OPERATION_CHANGED, source: OPERATION_JOURNAL_KIT.id, traceId: ctx.traceId, payload: settledPayload },
        { type: EVENT_SIGNAL_RESOLVED, source: OPERATION_JOURNAL_KIT.id, traceId: ctx.traceId, payload: signal },
      ],
    })
    .catch((err: unknown) => {
      // Settled by a probe or a person in between: theirs stands.
      if (!isCasConflict(err)) throw err;
    });
}
