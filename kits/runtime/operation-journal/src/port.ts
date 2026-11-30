import { NOTIFIER_PORT, type NotifierKitPort } from '@neusym/contract-notifier';
import {
  EVENT_OPERATION_CHANGED,
  type ListOperationsFilter,
  type OperationChangedPayload,
  type OperationRecord,
  type OperationsPort,
  type ReconcileOperationInput,
  type SweepUnknownOptions,
  type SweepUnknownResult,
} from '@neusym/contract-operations';
import { SCHEDULER_PORT, type SchedulerPort } from '@neusym/contract-scheduler';
import { SECRETS_PORT, type SecretsPort } from '@neusym/contract-secrets';
import { EVENT_SIGNAL_RESOLVED, type SignalResolvedPayload } from '@neusym/contract-tasks';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import type { RuntimeContext } from '@neusym/sdk';
import { OPERATION_JOURNAL_KIT, OPERATION_SIGNAL_KIND, OPERATIONS_COLLECTION } from './constants.js';
import { isCasConflict, opDocId, untrustedReconciledResult } from './helpers.js';
import type { OperationJournalRuntime } from './types.js';

export function createOperationsPort(rt: OperationJournalRuntime): OperationsPort {
  const { handles, probeBaseDelayMs, probeMaxDelayMs, maxProbeAttempts } = rt;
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
      const scheduler = handles.getPort<SchedulerPort>(SCHEDULER_PORT);
      const secrets = handles.getPort<SecretsPort>(SECRETS_PORT);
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
        const op = candidate.data;
        let probeOutcome:
          | {
              status: 'CONFIRMED' | 'REJECTED' | 'PENDING';
              data?: Record<string, unknown>;
              fetchedAtMs?: number;
              errorCode?: string;
              reason?: string;
              declassified?: boolean;
            }
          | undefined;
        let probeErr: string | undefined;
        try {
          probeOutcome = await tools.probeOperation(ctx, op.toolName, {
            opKey: op.opKey,
            args: op.args ?? {},
            paramsHash: op.paramsHash,
          });
        } catch (err) {
          const raw = err instanceof Error ? err.message : String(err);
          probeErr = secrets ? secrets.redactText(ctx, raw) : raw;
        }

        if (!probeOutcome || probeOutcome.status === 'PENDING') {
          pending++;
          const nextAttempts = (op.probeAttempts ?? 0) + 1;
          const exhausted = nextAttempts >= maxProbeAttempts;
          const backoffMs = Math.min(probeMaxDelayMs, probeBaseDelayMs * 2 ** Math.min(20, nextAttempts - 1));
          const nowIso = ctx.nowIso();
          const reason = probeErr ?? probeOutcome?.reason ?? 'Operation outcome remains pending.';

          const current = await store.get<OperationRecord>(OPERATIONS_COLLECTION, candidate.id);
          if (!current || current.data.status !== 'UNKNOWN') continue;
          const patched: OperationRecord = {
            ...current.data,
            probeAttempts: nextAttempts,
            nextProbeAtMs: ctx.nowMs() + backoffMs,
            lastProbeError: reason,
            ...(exhausted ? { escalatedAt: nowIso } : {}),
            updatedAt: nowIso,
          };
          try {
            await store.commit({
              writes: [
                {
                  kind: 'put',
                  collection: OPERATIONS_COLLECTION,
                  id: candidate.id,
                  data: patched as unknown as Record<string, unknown>,
                  expectedVersion: current.version,
                },
              ],
            });
          } catch (err) {
            if (isCasConflict(err)) continue;
            throw err;
          }

          if (exhausted) {
            escalated++;
            if (notifier) {
              await notifier.notify(ctx, {
                id: `op:${op.opKey}:probe-exhausted`,
                tenantId: ctx.tenantId,
                kind: 'reconciliation_needed',
                ref: op.opKey,
                title: `Operation "${op.opKey}" requires manual reconciliation`,
                summary: `Autonomous probe exhausted ${nextAttempts} attempts on "${op.toolName}": ${reason}`,
                ...(op.taskId !== undefined ? { taskId: op.taskId } : {}),
                ...(op.goalId !== undefined ? { goalId: op.goalId } : {}),
              });
            }
          } else if (scheduler) {
            await scheduler
              .scheduleTimer(ctx, {
                id: `op-probe:${op.opKey}:${nextAttempts + 1}`,
                delayMs: backoffMs,
                ...(op.taskId !== undefined ? { taskId: op.taskId } : {}),
                purpose: 'operation-probe',
              })
              .catch(() => undefined);
          }
          continue;
        }

        // CONFIRMED or REJECTED
        const finalStatus = probeOutcome.status;
        for (let casAttempt = 0; casAttempt < 5; casAttempt++) {
          const current = await store.get<OperationRecord>(OPERATIONS_COLLECTION, candidate.id);
          if (!current || current.data.status !== 'UNKNOWN') break;
          const nowIso = ctx.nowIso();
          const resultEnvelope: Readonly<Record<string, unknown>> | undefined =
            finalStatus === 'CONFIRMED'
              ? {
                  data: probeOutcome.data ?? { reconciled: true, opKey: op.opKey },
                  untrusted: probeOutcome.declassified === true ? false : true,
                  ...(probeOutcome.fetchedAtMs !== undefined ? { fetchedAtMs: probeOutcome.fetchedAtMs } : {}),
                }
              : undefined;
          const settled: OperationRecord = {
            ...current.data,
            status: finalStatus,
            ...(resultEnvelope !== undefined ? { result: resultEnvelope } : {}),
            ...(finalStatus === 'REJECTED'
              ? {
                  errorCode: probeOutcome.errorCode ?? 'OPERATION_REJECTED',
                  errorMessage: probeOutcome.reason ?? `Operation "${op.opKey}" rejected according to probe.`,
                }
              : {}),
            ...(probeOutcome.reason !== undefined ? { reconciledNote: probeOutcome.reason } : {}),
            reconciledSource: 'probe',
            reconciledAt: nowIso,
            probeAttempts: (current.data.probeAttempts ?? 0) + 1,
            updatedAt: nowIso,
          };
          const changedPayload: OperationChangedPayload = {
            opKey: settled.opKey,
            status: settled.status,
            previousStatus: 'UNKNOWN',
            toolName: settled.toolName,
            ...(settled.taskId !== undefined ? { taskId: settled.taskId } : {}),
            ...(settled.runId !== undefined ? { runId: settled.runId } : {}),
          };
          const sigPayload: SignalResolvedPayload = {
            kind: OPERATION_SIGNAL_KIND,
            ref: settled.opKey,
            ...(settled.taskId !== undefined ? { taskId: settled.taskId } : {}),
            outcome: settled.status,
            byClock: true,
          };
          try {
            await store.commit({
              writes: [
                {
                  kind: 'put',
                  collection: OPERATIONS_COLLECTION,
                  id: candidate.id,
                  data: settled as unknown as Record<string, unknown>,
                  expectedVersion: current.version,
                },
              ],
              events: [
                {
                  type: EVENT_OPERATION_CHANGED,
                  source: OPERATION_JOURNAL_KIT.id,
                  traceId: ctx.traceId,
                  payload: changedPayload,
                },
                {
                  type: EVENT_SIGNAL_RESOLVED,
                  source: OPERATION_JOURNAL_KIT.id,
                  traceId: ctx.traceId,
                  payload: sigPayload,
                },
              ],
            });
            if (finalStatus === 'CONFIRMED') confirmed++;
            else rejected++;
            break;
          } catch (err) {
            if (isCasConflict(err)) continue;
            throw err;
          }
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
      errorCode: 'OPERATION_OUTCOME_UNKNOWN',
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
