import {
  EVENT_OPERATION_CHANGED,
  OPERATIONS_CONTRACT,
  OPERATIONS_EVENTS,
  OPERATIONS_PORT,
  operationParamsHash,
  type ListOperationsFilter,
  type OperationChangedPayload,
  type OperationRecord,
  type OperationStatus,
  type OperationsPort,
  type ReconcileOperationInput,
} from '@nsym/contract-operations';
import { SECRETS_CONTRACT, SECRETS_PORT, type SecretsPort } from '@nsym/contract-secrets';
import {
  COMPLETION_NEEDS_RECONCILIATION,
  TASKS_POINTS,
  type TaskCompleteInput,
} from '@nsym/contract-tasks';
import {
  TOOLS_CONTRACT,
  TOOLS_POINTS,
  isActionNotStarted,
  type ActionAuthorizeInput,
  type ActionExecuteInput,
  type ActionExecuteOutput,
} from '@nsym/contract-tools';
import {
  StoreError,
  stableHash,
  type KitDefinition,
  type KitManifest,
  type RuntimeContext,
} from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const OPERATION_JOURNAL_KIT: KitManifest = kitJson as KitManifest;

const OPERATIONS_COLLECTION = 'operations' as const;

function opDocId(opKey: string): string {
  return `op_${stableHash(opKey)}`;
}

function isCasConflict(err: unknown): boolean {
  return err instanceof StoreError && err.code === 'CAS_CONFLICT';
}

function isDefinitiveRejection(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; outcome?: unknown };
  return e.code === 'OPERATION_REJECTED' || e.outcome === 'rejected';
}

function isWriteEffect(effect: ActionAuthorizeInput['effect']): boolean {
  return effect === 'execute' || effect === 'commit';
}

const ACTION_OUTPUT_ENVELOPE_KEYS: ReadonlySet<string> = new Set(['data', 'untrusted', 'fetchedAtMs', 'wait']);

/** A record `reconcileOperation` settled; older ones carry only `reconciledBy` or `reconciledNote`. */
function wasReconciled(op: OperationRecord): boolean {
  return op.reconciledAt !== undefined || op.reconciledBy !== undefined || op.reconciledNote !== undefined;
}

/**
 * The stored form of a result a person settled through `reconcileOperation`: an action-output
 * envelope with `untrusted: true`. A person's account of an outcome is not a tool output the
 * gateway judged, so the `untrusted` it carries is overridden; honouring `untrusted: false` would
 * let a reconcile mint trusted evidence that completion checks on trusted artifacts accept. An
 * envelope keeps its `data` (and `fetchedAtMs`); any other object becomes the `data` whole, so a
 * retry replays a well-formed tool result. A `wait` is dropped: a settled operation awaits nothing.
 */
function untrustedReconciledResult(
  result: Readonly<Record<string, unknown>> | undefined,
  opKey: string
): Readonly<Record<string, unknown>> {
  if (result === undefined) return { data: { reconciled: true, opKey }, untrusted: true };
  const data = result.data;
  const isEnvelope =
    Object.hasOwn(result, 'data') &&
    data !== null &&
    typeof data === 'object' &&
    !Array.isArray(data) &&
    Object.keys(result).every((k) => ACTION_OUTPUT_ENVELOPE_KEYS.has(k));
  if (!isEnvelope) return { data: { ...result }, untrusted: true };
  const fetchedAtMs =
    typeof result.fetchedAtMs === 'number' && Number.isFinite(result.fetchedAtMs) ? result.fetchedAtMs : undefined;
  return { data, untrusted: true, ...(fetchedAtMs !== undefined ? { fetchedAtMs } : {}) };
}

export const operationJournalKit: KitDefinition = {
  manifest: OPERATION_JOURNAL_KIT,
  contracts: {
    ports: [OPERATIONS_CONTRACT, SECRETS_CONTRACT, TOOLS_CONTRACT],
    points: [...TASKS_POINTS, ...TOOLS_POINTS],
    events: [...OPERATIONS_EVENTS],
  },
  create(handles) {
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

    const resolveExistingOperation = (
      existing: OperationRecord,
      toolName: string,
      paramsHash: string
    ): ActionExecuteOutput => {
      if (existing.toolName !== toolName || existing.paramsHash !== paramsHash) {
        throw Object.assign(
          new Error(
            `Operation key "${existing.opKey}" already exists with different parameters (expected "${existing.toolName}").`
          ),
          { code: 'OPERATION_PARAMS_MISMATCH' }
        );
      }
      if (existing.status === 'CONFIRMED') {
        // A settled record replays untrusted, including one stored before reconcile marked it so.
        if (wasReconciled(existing)) {
          return untrustedReconciledResult(existing.result, existing.opKey) as unknown as ActionExecuteOutput;
        }
        return (existing.result ??
          untrustedReconciledResult(undefined, existing.opKey)) as unknown as ActionExecuteOutput;
      }
      if (existing.status === 'REJECTED') {
        throw Object.assign(
          new Error(existing.errorMessage ?? `Operation "${existing.opKey}" was previously rejected.`),
          { code: existing.errorCode ?? 'OPERATION_REJECTED' }
        );
      }
      throw Object.assign(
        new Error(
          `Operation "${existing.opKey}" is in status "${existing.status}" and must be reconciled before retrying.`
        ),
        { code: existing.status === 'UNKNOWN' ? 'OPERATION_OUTCOME_UNKNOWN' : 'OPERATION_IN_FLIGHT' }
      );
    };

    return {
      ports: {
        [OPERATIONS_PORT]: operationsPort,
      },
      guards: {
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

          // 2. Operation-key parameter match & unresolved-outcome guard for external writes (v5-15)
          if (isWriteEffect(proposal.effect) && proposal.opKey !== undefined) {
            if (typeof proposal.opKey !== 'string' || proposal.opKey.trim().length === 0) {
              return {
                decision: 'deny',
                code: 'INVALID_OP_KEY',
                reason: 'Operation key (opKey) must be a non-empty string when provided.',
              };
            }
            const existing = await store.get<OperationRecord>(OPERATIONS_COLLECTION, opDocId(proposal.opKey));
            if (existing) {
              const paramsHash = operationParamsHash(proposal.toolName, proposal.args);
              if (existing.data.toolName !== proposal.toolName || existing.data.paramsHash !== paramsHash) {
                return {
                  decision: 'deny',
                  code: 'OPERATION_PARAMS_MISMATCH',
                  reason: `Operation key "${proposal.opKey}" cannot be reused with different tool or parameters.`,
                };
              }
              if (existing.data.status === 'UNKNOWN') {
                return {
                  decision: 'deny',
                  code: 'OPERATION_OUTCOME_UNKNOWN',
                  reason: `Operation "${proposal.opKey}" has UNKNOWN outcome and must be reconciled before retrying.`,
                };
              }
              if (existing.data.status === 'PREPARED') {
                return {
                  decision: 'deny',
                  code: 'OPERATION_IN_FLIGHT',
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
      },
      intercepts: {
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
          const prepared: OperationRecord = {
            id: docId,
            opKey,
            tenantId: ctx.tenantId,
            toolName: input.toolName,
            effect: input.effect,
            paramsHash,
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
      },
    };
  },
};

export function createOperationJournalKit(): KitDefinition {
  return operationJournalKit;
}

export default operationJournalKit;
