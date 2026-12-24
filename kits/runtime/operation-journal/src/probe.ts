import { NOTIFIER_PORT, type NotifierKitPort } from '@neusym/contract-notifier';
import {
  CODE_OPERATION_REJECTED,
  EVENT_OPERATION_CHANGED,
  type OperationChangedPayload,
  type OperationRecord,
} from '@neusym/contract-operations';
import { SCHEDULER_PORT, type SchedulerPort } from '@neusym/contract-scheduler';
import { REDACTOR_PORT, type RedactorPort } from '@neusym/contract-redactor';
import { EVENT_SIGNAL_RESOLVED, type SignalResolvedPayload } from '@neusym/contract-tasks';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import type { RuntimeContext, StoredDoc } from '@neusym/sdk';
import { OPERATION_JOURNAL_KIT, OPERATION_SIGNAL_KIND, OPERATIONS_COLLECTION } from './constants.js';
import { findOperationDoc, isCasConflict } from './helpers.js';
import type { OperationJournalRuntime } from './types.js';

/** What one probe of an `UNKNOWN` operation did. */
export type ProbeOnceOutcome = 'confirmed' | 'rejected' | 'pending' | 'escalated' | 'superseded';

/**
 * Probes one `UNKNOWN` operation through its tool's `probeOperation`: settles it `CONFIRMED` or
 * `REJECTED` (waking its task with `signal.resolved`), or, while still pending, records the attempt,
 * schedules the next `op-probe:` timer with backoff, and escalates to a person once
 * `maxProbeAttempts` is reached. `superseded` when something else settled it first.
 */
export async function probeOperationOnce(
  rt: OperationJournalRuntime,
  ctx: RuntimeContext,
  candidate: StoredDoc<OperationRecord>
): Promise<ProbeOnceOutcome> {
  const { handles, probeBaseDelayMs, probeMaxDelayMs, maxProbeAttempts } = rt;
  const store = handles.storeFor(ctx);
  const tools = handles.getPort<ToolsPort>(TOOLS_PORT);
  const notifier = handles.getPort<NotifierKitPort>(NOTIFIER_PORT);
  const scheduler = handles.getPort<SchedulerPort>(SCHEDULER_PORT);
  const secrets = handles.getPort<RedactorPort>(REDACTOR_PORT);
  if (!tools?.probeOperation) return 'pending';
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
    const nextAttempts = (op.probeAttempts ?? 0) + 1;
    const exhausted = nextAttempts >= maxProbeAttempts;
    const backoffMs = Math.min(probeMaxDelayMs, probeBaseDelayMs * 2 ** Math.min(20, nextAttempts - 1));
    const nowIso = ctx.nowIso();
    const reason = probeErr ?? probeOutcome?.reason ?? 'Operation outcome remains pending.';

    const current = await store.get<OperationRecord>(OPERATIONS_COLLECTION, candidate.id);
    if (!current || current.data.status !== 'UNKNOWN') return 'pending';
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
      if (isCasConflict(err)) return 'pending';
      throw err;
    }

    if (exhausted) {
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
          // As deep in its event chain as the probe before: each one is set from the last one's firing.
          continues: `op-probe:${op.opKey}:${nextAttempts}`,
          ...(op.taskId !== undefined ? { taskId: op.taskId } : {}),
          purpose: 'operation-probe',
        })
        .catch(() => undefined);
    }
    return exhausted ? 'escalated' : 'pending';
  }

  // CONFIRMED or REJECTED
  const finalStatus = probeOutcome.status;
  for (let casAttempt = 0; casAttempt < 5; casAttempt++) {
    const current = await store.get<OperationRecord>(OPERATIONS_COLLECTION, candidate.id);
    if (!current || current.data.status !== 'UNKNOWN') return 'superseded';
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
            errorCode: probeOutcome.errorCode ?? CODE_OPERATION_REJECTED,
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
      return finalStatus === 'CONFIRMED' ? 'confirmed' : 'rejected';
    } catch (err) {
      if (isCasConflict(err)) continue;
      throw err;
    }
  }
  return 'superseded';
}

/** The `opKey` an `op-probe:<opKey>:<attempt>` timer probes, or undefined for any other timer. */
export function opKeyOfProbeTimer(ref: string): string | undefined {
  const m = /^op-probe:(.+):\d+$/.exec(ref);
  return m?.[1];
}

/**
 * A fired `op-probe:` timer: probes its operation when it is still `UNKNOWN`, due, within its
 * attempts, and its tool can be probed. Anything else (already settled, or probed by a sweep in the
 * meantime) is left alone.
 */
export async function probeOnTimer(rt: OperationJournalRuntime, ctx: RuntimeContext, opKey: string): Promise<void> {
  const doc = await findOperationDoc(rt.handles.storeFor(ctx), opKey);
  if (!doc || doc.data.status !== 'UNKNOWN') return;
  if ((doc.data.probeAttempts ?? 0) >= rt.maxProbeAttempts) return;
  if (doc.data.nextProbeAtMs !== undefined && doc.data.nextProbeAtMs > ctx.nowMs()) return;
  if (rt.handles.getPort<ToolsPort>(TOOLS_PORT)?.getTool(doc.data.toolName)?.supportsProbe !== true) return;
  await probeOperationOnce(rt, ctx, doc);
}
