import {
  computeSawHash,
  EVENT_CONVERGENCE_STALLED,
  type ConvergenceAttemptEntry,
  type ConvergenceLedger,
  type ConvergencePort,
  type ConvergenceStalledPayload,
  type ConvergenceStatus,
  type RecordConvergenceAttemptInput,
} from '@neusym/contract-convergence';
import { NOTIFIER_PORT, type NotifierKitPort } from '@neusym/contract-notifier';
import { WORKING_STATE_PORT, type WorkingStatePort } from '@neusym/contract-working-state';
import { compareText, type RuntimeContext } from '@neusym/sdk';
import { COLLECTION, CONVERGENCE_KIT, MAX_CAS_ATTEMPTS } from './constants.js';
import { isCasConflict } from './helpers.js';
import { redact } from './redaction.js';
import type { ConvergenceRuntime } from './types.js';

export function createConvergencePort(rt: ConvergenceRuntime): ConvergencePort {
  const { handles, maxSameSawRepeats, maxDeadEnds, maxSawChars } = rt;
  const convergencePort: ConvergencePort = {
    async recordAttempt(ctx: RuntimeContext, input: RecordConvergenceAttemptInput): Promise<ConvergenceLedger> {
      const scopeId = typeof input.scopeId === 'string' ? input.scopeId.trim() : '';
      if (scopeId.length === 0) {
        throw new Error('Convergence recordAttempt requires a non-empty scopeId.');
      }
      const stageReached = typeof input.stageReached === 'string' ? input.stageReached.trim() : '';
      if (stageReached.length === 0) {
        throw new Error('Convergence recordAttempt requires a non-empty stageReached.');
      }
      const notRunCount =
        typeof input.notRunCount === 'number' && Number.isFinite(input.notRunCount)
          ? Math.max(0, Math.floor(input.notRunCount))
          : 0;
      const failureSignatures = [...new Set(input.failureSignatures.map((s) => redact(rt, ctx, s)).filter(Boolean))].sort(
        compareText
      );
      const haltCode =
        typeof input.haltCode === 'string' && input.haltCode.trim().length > 0 ? input.haltCode.trim() : undefined;
      const sawHash = computeSawHash({
        stageReached,
        notRunCount,
        failureSignatures,
        ...(haltCode !== undefined ? { haltCode } : {}),
      });
      const safeSaw = redact(rt, ctx, input.saw).slice(0, maxSawChars);
      const safeExpected = input.expected !== undefined ? redact(rt, ctx, input.expected).slice(0, maxSawChars) : undefined;
      const safeFence =
        input.fence !== undefined
          ? [...new Set(input.fence.map((f) => redact(rt, ctx, f).slice(0, 240)).filter(Boolean))]
          : undefined;
      const attemptKey =
        typeof input.attemptKey === 'string' && input.attemptKey.trim().length > 0
          ? input.attemptKey.trim()
          : input.taskId !== undefined
            ? `task:${input.taskId}`
            : undefined;

      const provisional = input.provisional === true;

      const store = handles.storeFor(ctx);
      let committedLedger: ConvergenceLedger | undefined;
      let newEntry: ConvergenceAttemptEntry | undefined;
      let transitionedToStalled = false;
      let stallRepeatCount = 0;

      for (let attempt = 1; ; attempt++) {
        const existingDoc = await store.get<ConvergenceLedger>(COLLECTION, scopeId);
        const prev = existingDoc?.data;
        // The same attempt recorded again is a no-op, unless the entry is a provisional one and this
        // record is not: the richer record then replaces it, whichever of the two landed first.
        const replacedIdx =
          prev && attemptKey !== undefined ? prev.attempts.findIndex((a) => a.attemptKey === attemptKey) : -1;
        const replaced = replacedIdx >= 0 ? prev!.attempts[replacedIdx]! : undefined;
        if (prev && replaced !== undefined && (provisional || replaced.provisional !== true)) {
          return prev;
        }

        const now = ctx.nowIso();
        const nextAttemptNo =
          replaced?.attempt ?? (prev?.attempts.reduce((m, a) => Math.max(m, a.attempt), 0) ?? 0) + 1;
        const entry: ConvergenceAttemptEntry = {
          attempt: nextAttemptNo,
          ...(attemptKey !== undefined ? { attemptKey } : {}),
          ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
          ...(input.stepId !== undefined ? { stepId: input.stepId } : {}),
          ...(input.approach !== undefined ? { approach: redact(rt, ctx, input.approach).slice(0, 240) } : {}),
          stageReached,
          notRunCount,
          failureSignatures,
          ...(haltCode !== undefined ? { haltCode } : {}),
          saw: safeSaw,
          sawHash,
          recordedAt: now,
          ...(provisional ? { provisional: true as const } : {}),
        };

        const prevCounts: Record<string, number> = { ...(prev?.sawCounts ?? {}) };
        if (replaced !== undefined) {
          // The replaced provisional fingerprint no longer counts toward a stall.
          const left = (prevCounts[replaced.sawHash] ?? 0) - 1;
          if (left > 0) prevCounts[replaced.sawHash] = left;
          else delete prevCounts[replaced.sawHash];
        }
        const nextCount = (prevCounts[sawHash] ?? 0) + 1;
        const nextCounts: Record<string, number> = { ...prevCounts, [sawHash]: nextCount };
        const allAttempts =
          replaced !== undefined
            ? prev!.attempts.map((a, i) => (i === replacedIdx ? entry : a))
            : [...(prev?.attempts ?? []), entry];
        const trimmedAttempts =
          allAttempts.length > maxDeadEnds ? allAttempts.slice(allAttempts.length - maxDeadEnds) : allAttempts;

        const nowStalled = nextCount >= maxSameSawRepeats;
        const wasStalled = prev?.status === 'stalled';
        const nextStatus: ConvergenceStatus = nowStalled ? 'stalled' : 'active';
        const stalledReason = nowStalled
          ? `Identical SAW fingerprint (${sawHash.slice(0, 12)}) repeated ${nextCount} time(s) at stage "${stageReached}" (limit ${maxSameSawRepeats}).`
          : prev?.stalledReason;

        const nextLedger: ConvergenceLedger = {
          scopeId,
          tenantId: ctx.tenantId,
          status: nextStatus,
          ...(safeExpected !== undefined
            ? { expected: safeExpected }
            : prev?.expected !== undefined
              ? { expected: prev.expected }
              : {}),
          ...(safeFence !== undefined
            ? { fence: safeFence }
            : prev?.fence !== undefined
              ? { fence: prev.fence }
              : {}),
          attempts: trimmedAttempts,
          sawCounts: nextCounts,
          latestSawHash: trimmedAttempts[trimmedAttempts.length - 1]!.sawHash,
          ...(nowStalled ? { stalledAt: prev?.stalledAt ?? now, stalledReason } : {}),
          createdAt: prev?.createdAt ?? now,
          updatedAt: now,
        };

        const stalledPayload: ConvergenceStalledPayload | undefined =
          nowStalled && !wasStalled
            ? {
                scopeId,
                sawHash,
                repeatCount: nextCount,
                attempts: nextAttemptNo,
                stageReached,
                ...(haltCode !== undefined ? { haltCode } : {}),
              }
            : undefined;

        try {
          await store.commit({
            writes: [
              {
                kind: 'put',
                collection: COLLECTION,
                id: scopeId,
                data: nextLedger as unknown as Record<string, unknown>,
                expectedVersion: existingDoc?.version ?? 0,
              },
            ],
            ...(stalledPayload !== undefined
              ? {
                  events: [
                    {
                      type: EVENT_CONVERGENCE_STALLED,
                      source: CONVERGENCE_KIT.id,
                      traceId: ctx.traceId,
                      payload: stalledPayload,
                    },
                  ],
                }
              : {}),
          });
          committedLedger = nextLedger;
          newEntry = entry;
          transitionedToStalled = stalledPayload !== undefined;
          stallRepeatCount = nextCount;
          break;
        } catch (err) {
          if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
        }
      }

      if (transitionedToStalled) {
        const notifier = handles.getPort<NotifierKitPort>(NOTIFIER_PORT);
        if (notifier) {
          await notifier
            .notify(ctx, {
              id: `conv-stall:${scopeId}:${sawHash.slice(0, 16)}`,
              tenantId: ctx.tenantId,
              kind: 'escalation',
              ref: scopeId,
              title: `Convergence stalled on scope ${scopeId}`,
              summary: `Identical SAW fingerprint repeated ${stallRepeatCount} times at stage "${stageReached}".`,
              metadata: { scopeId, sawHash, repeatCount: stallRepeatCount, stageReached },
            })
            .catch(() => undefined);
        }
      }

      if (newEntry) {
        const workingState = handles.getPort<WorkingStatePort>(WORKING_STATE_PORT);
        if (workingState) {
          await workingState
            .updateState(ctx, {
              scopeId,
              appendTried: [
                {
                  approach: newEntry.approach ?? newEntry.stageReached,
                  outcome: 'failed',
                  sawHash: newEntry.sawHash,
                  note: newEntry.saw.slice(0, 240),
                  ...(newEntry.taskId !== undefined ? { taskId: newEntry.taskId } : {}),
                },
              ],
              // The SAW text comes from a failed run's halt reason or tool output, which this kit's
              // own feedback item marks tainted: the mirrored ledger must stay untrusted too.
              fromModel: true,
            })
            .catch(() => undefined);
        }
      }

      return committedLedger!;
    },

    async markConverged(ctx: RuntimeContext, scopeId: string): Promise<ConvergenceLedger | undefined> {
      const store = handles.storeFor(ctx);
      for (let attempt = 1; ; attempt++) {
        const doc = await store.get<ConvergenceLedger>(COLLECTION, scopeId);
        if (!doc) return undefined;
        const now = ctx.nowIso();
        const { stalledAt: _sa, stalledReason: _sr, ...rest } = doc.data;
        const next: ConvergenceLedger = {
          ...rest,
          status: 'converged',
          convergedAt: now,
          updatedAt: now,
        };
        try {
          await store.commit({
            writes: [
              {
                kind: 'put',
                collection: COLLECTION,
                id: scopeId,
                data: next as unknown as Record<string, unknown>,
                expectedVersion: doc.version,
              },
            ],
          });
          return next;
        } catch (err) {
          if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
        }
      }
    },

    async resetScope(ctx: RuntimeContext, scopeId: string): Promise<ConvergenceLedger | undefined> {
      const store = handles.storeFor(ctx);
      for (let attempt = 1; ; attempt++) {
        const doc = await store.get<ConvergenceLedger>(COLLECTION, scopeId);
        if (!doc) return undefined;
        const now = ctx.nowIso();
        const { stalledAt: _sa, stalledReason: _sr, convergedAt: _ca, ...rest } = doc.data;
        const next: ConvergenceLedger = {
          ...rest,
          status: 'active',
          sawCounts: {},
          updatedAt: now,
        };
        try {
          await store.commit({
            writes: [
              {
                kind: 'put',
                collection: COLLECTION,
                id: scopeId,
                data: next as unknown as Record<string, unknown>,
                expectedVersion: doc.version,
              },
            ],
          });
          return next;
        } catch (err) {
          if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
        }
      }
    },

    async getLedger(ctx: RuntimeContext, scopeId: string): Promise<ConvergenceLedger | undefined> {
      const doc = await handles.storeFor(ctx).get<ConvergenceLedger>(COLLECTION, scopeId);
      return doc?.data;
    },

    async listLedgers(
      ctx: RuntimeContext,
      filter?: { readonly status?: ConvergenceStatus }
    ): Promise<readonly ConvergenceLedger[]> {
      const store = handles.storeFor(ctx);
      const docs =
        filter?.status !== undefined
          ? await store.query<ConvergenceLedger>(COLLECTION, { index: 'by_status', values: [filter.status] })
          : await store.query<ConvergenceLedger>(COLLECTION, { index: 'by_tenant', values: [ctx.tenantId] });
      return docs.map((d) => d.data).sort((a, b) => compareText(a.scopeId, b.scopeId));
    },
  };
  return convergencePort;
}
