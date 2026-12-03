import {
  CODE_BUDGET_SCOPE_NOT_FOUND,
  CODE_FENCE_UNVERIFIABLE,
  EVENT_KILL_SWITCH_CHANGED,
  HALT_BUDGET_COST_EXCEEDED,
  HALT_BUDGET_COST_UNPRICED,
  HALT_BUDGET_DURATION_EXCEEDED,
  HALT_BUDGET_TOKENS_EXCEEDED,
  HALT_BUDGET_VELOCITY_EXCEEDED,
  HALT_KILL_SWITCH_ACTIVE,
  HALT_TOKENS_RESERVED,
  type AttemptReservation,
  type BudgetLedger,
  type BudgetLimits,
  type BudgetPort,
  type KillSwitchChangedPayload,
  type ReserveAttemptInput,
  type ReserveAttemptResult,
} from '@neusym/contract-budget';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { StoreError } from '@neusym/sdk';
import { BUDGET_KIT, KILL_SWITCH_DOC_ID, MAX_LEDGER_WRITE_ATTEMPTS } from './constants.js';
import { casRetryDelay, isDurationExceeded, isVelocityExceeded } from './helpers.js';
import {
  chargeUsage,
  held,
  ledgerFor,
  releaseAttemptReservation,
  releaseReservation,
  sweepAttempts,
  usageDedupeKey,
  validateLimits,
  withAttemptReservations,
} from './ledger.js';
import type { BudgetRuntime, KillSwitchDoc } from './types.js';

export function createBudgetPort(rt: BudgetRuntime): BudgetPort {
  const { handles, killSwitchDefault, attemptReservationTtlMs } = rt;
  const budgetPort: BudgetPort = {
    async setScopeBudget(ctx, scopeId, limits: BudgetLimits) {
      if (scopeId === KILL_SWITCH_DOC_ID) {
        throw new Error(`Budget scope id "${KILL_SWITCH_DOC_ID}" is reserved.`);
      }
      validateLimits(limits);
      const store = handles.storeFor(ctx);
      for (let attempt = 1; ; attempt++) {
        const existing = await store.get<BudgetLedger>('budget_ledgers', scopeId);
        const ledger: BudgetLedger = existing
          ? { ...sweepAttempts(existing.data, ctx.nowMs()), limits: { ...limits } }
          : {
              scopeId,
              limits: { ...limits },
              usedSteps: 0,
              usedActions: 0,
              usedTokens: 0,
              usedCostUsd: 0,
            };
        try {
          await store.commit({
            writes: [
              {
                kind: 'put',
                collection: 'budget_ledgers',
                id: scopeId,
                data: ledger as unknown as Record<string, unknown>,
                expectedVersion: existing?.version ?? 0,
              },
            ],
          });
          return ledger;
        } catch (err) {
          const conflict = err instanceof StoreError && err.code === 'CAS_CONFLICT';
          if (!conflict || attempt >= MAX_LEDGER_WRITE_ATTEMPTS) throw err;
          await casRetryDelay(attempt, `${ctx.runId ?? ctx.taskId ?? ctx.traceId}`);
        }
      }
    },

    async getScopeBudget(ctx, scopeId) {
      if (scopeId === KILL_SWITCH_DOC_ID) return undefined;
      const doc = await handles.storeFor(ctx).get<BudgetLedger>('budget_ledgers', scopeId);
      return doc ? sweepAttempts(doc.data, ctx.nowMs()) : undefined;
    },

    async setKillSwitch(ctx, enabled, reason) {
      const store = handles.storeFor(ctx);
      for (let attempt = 1; ; attempt++) {
        const existing = await store.get<KillSwitchDoc>('budget_ledgers', KILL_SWITCH_DOC_ID);
        const next: KillSwitchDoc = { scopeId: KILL_SWITCH_DOC_ID, enabled, reason };
        const payload: KillSwitchChangedPayload = { enabled, reason };
        try {
          await store.commit({
            writes: [
              {
                kind: 'put',
                collection: 'budget_ledgers',
                id: KILL_SWITCH_DOC_ID,
                data: next as unknown as Record<string, unknown>,
                expectedVersion: existing?.version ?? 0,
              },
            ],
            events: [
              {
                type: EVENT_KILL_SWITCH_CHANGED,
                source: BUDGET_KIT.id,
                traceId: ctx.traceId,
                payload,
              },
            ],
          });
          return;
        } catch (err) {
          const conflict = err instanceof StoreError && err.code === 'CAS_CONFLICT';
          if (!conflict || attempt >= MAX_LEDGER_WRITE_ATTEMPTS) throw err;
          await casRetryDelay(attempt, `${ctx.runId ?? ctx.taskId ?? ctx.traceId}`);
        }
      }
    },

    async isKillSwitchEnabled(ctx) {
      const doc = await handles.storeFor(ctx).get<KillSwitchDoc>('budget_ledgers', KILL_SWITCH_DOC_ID);
      return doc ? doc.data.enabled : killSwitchDefault;
    },

    async recordModelUsage(ctx, scopeId, usage, usageKey) {
      if (scopeId === KILL_SWITCH_DOC_ID || (ctx.mode ?? 'live') !== 'live') return undefined;
      return chargeUsage(rt, ctx, scopeId, usage, usageDedupeKey(usageKey), ctx.runId);
    },

    async releaseTokenReservation(ctx, scopeId) {
      if (scopeId === KILL_SWITCH_DOC_ID) return;
      await releaseReservation(rt, ctx, scopeId, ctx.runId);
    },

    async reserveAttempt(ctx, input: ReserveAttemptInput): Promise<ReserveAttemptResult> {
      if ((ctx.mode ?? 'live') !== 'live') {
        return { ok: true };
      }
      if (typeof input.scopeId !== 'string' || input.scopeId.trim().length === 0 || input.scopeId === KILL_SWITCH_DOC_ID) {
        throw new Error(`Invalid budget scopeId "${String(input.scopeId)}".`);
      }
      if (typeof input.attemptId !== 'string' || input.attemptId.length < 1 || input.attemptId.length > 128) {
        throw new Error(`attemptId must be 1 to 128 characters, got ${JSON.stringify(input.attemptId)}.`);
      }
      if (typeof input.maxTokens !== 'number' || !Number.isInteger(input.maxTokens) || input.maxTokens < 1) {
        throw new Error(`maxTokens must be a positive integer, got ${String(input.maxTokens)}.`);
      }
      if (
        input.maxCostUsd !== undefined &&
        (typeof input.maxCostUsd !== 'number' || !Number.isFinite(input.maxCostUsd) || input.maxCostUsd < 0)
      ) {
        throw new Error(`maxCostUsd must be a finite non-negative number, got ${String(input.maxCostUsd)}.`);
      }
      if (
        input.claimEpoch !== undefined &&
        (typeof input.claimEpoch !== 'number' || !Number.isInteger(input.claimEpoch) || input.claimEpoch < 1)
      ) {
        throw new Error(`claimEpoch must be a positive integer, got ${String(input.claimEpoch)}.`);
      }
      if (input.claimEpoch !== undefined && (typeof input.runId !== 'string' || input.runId.length === 0)) {
        // A claim without the run it holds cannot be checked; dropping it would skip the fence.
        throw new Error('claimEpoch requires the runId it claims.');
      }

      const store = handles.storeFor(ctx);
      const ksDoc = await store.get<KillSwitchDoc>('budget_ledgers', KILL_SWITCH_DOC_ID);
      if (ksDoc ? ksDoc.data.enabled : killSwitchDefault) {
        return {
          ok: false,
          code: HALT_KILL_SWITCH_ACTIVE,
          reason: 'Kill switch is active: new attempt reservations are halted.',
        };
      }

      if (input.runId !== undefined && input.claimEpoch !== undefined) {
        // The fence fails closed: a caller that names its claim is refused when the claim cannot be
        // read (`tasks@1` is optional for this kit), since a reservation made then could be for a
        // run another executor has taken over.
        const tasks = handles.getPort<TasksPort>(TASKS_PORT);
        if (!tasks) {
          return {
            ok: false,
            code: CODE_FENCE_UNVERIFIABLE,
            reason: `Run "${input.runId}" claimEpoch ${input.claimEpoch} cannot be checked: no tasks@1 provider is loaded.`,
          };
        }
        const run = await tasks.getRun(ctx, input.runId);
        if (!run || run.status !== 'running' || run.claimEpoch !== input.claimEpoch) {
          return {
            ok: false,
            code: 'FENCE_STALE',
            reason: `Run "${input.runId}" is no longer held by claimEpoch ${input.claimEpoch}.`,
          };
        }
      }

      for (let attempt = 1; ; attempt++) {
        const ledgerDoc = await ledgerFor(rt, store, input.scopeId);
        if (!ledgerDoc) {
          return {
            ok: false,
            code: CODE_BUDGET_SCOPE_NOT_FOUND,
            reason: `Budget scope "${input.scopeId}" has no configured ledger; configure a scope budget or defaultLimits before reserving attempts.`,
          };
        }
        const nowMs = ctx.nowMs();
        const swept = sweepAttempts(ledgerDoc.data, nowMs);

        if (swept.attemptReservations && Object.hasOwn(swept.attemptReservations, input.attemptId)) {
          return { ok: true, ledger: swept };
        }
        if (isDurationExceeded(swept, nowMs)) {
          return {
            ok: false,
            code: HALT_BUDGET_DURATION_EXCEEDED,
            reason: `Scope "${input.scopeId}" exceeded maxDurationMs (${swept.limits.maxDurationMs}ms).`,
          };
        }
        if (isVelocityExceeded(swept, nowMs, input.maxCostUsd ?? 0)) {
          return {
            ok: false,
            code: HALT_BUDGET_VELOCITY_EXCEEDED,
            reason: `Scope "${input.scopeId}" exceeded rolling spend velocity limit ($${swept.limits.maxSpendPerWindowUsd}).`,
          };
        }
        if (swept.limits.maxCostUsd !== undefined && (input.maxCostUsd === undefined || input.maxCostUsd <= 0)) {
          return {
            ok: false,
            code: HALT_BUDGET_COST_UNPRICED,
            reason: `Scope "${input.scopeId}" caps cost at maxCostUsd ${swept.limits.maxCostUsd}, but attempt "${input.attemptId}" supplied no positive maxCostUsd.`,
          };
        }

        const h = held(rt, swept, nowMs);
        if (swept.limits.maxTokens !== undefined) {
          if (swept.usedTokens + h.uncertainTokens + input.maxTokens > swept.limits.maxTokens) {
            return {
              ok: false,
              code: HALT_BUDGET_TOKENS_EXCEEDED,
              reason: `Scope "${input.scopeId}" has insufficient token budget for attempt "${input.attemptId}" (${input.maxTokens} tokens).`,
            };
          }
          if (swept.usedTokens + h.tokens + input.maxTokens > swept.limits.maxTokens) {
            return {
              ok: false,
              code: HALT_TOKENS_RESERVED,
              reason: `Scope "${input.scopeId}" tokens are currently reserved by other in-flight calls.`,
            };
          }
        }
        if (swept.limits.maxCostUsd !== undefined) {
          const reqCost = input.maxCostUsd!;
          if (swept.usedCostUsd + h.uncertainCostUsd + reqCost > swept.limits.maxCostUsd + 1e-12) {
            return {
              ok: false,
              code: HALT_BUDGET_COST_EXCEEDED,
              reason: `Scope "${input.scopeId}" has insufficient cost budget for attempt "${input.attemptId}" ($${reqCost}).`,
            };
          }
          if (swept.usedCostUsd + h.costUsd + reqCost > swept.limits.maxCostUsd + 1e-12) {
            return {
              ok: false,
              code: HALT_TOKENS_RESERVED,
              reason: `Scope "${input.scopeId}" cost budget is currently reserved by other in-flight calls.`,
            };
          }
        }

        const reqTtlMs =
          input.ttlMs !== undefined && Number.isFinite(input.ttlMs) && input.ttlMs > 0
            ? Math.min(Math.floor(input.ttlMs), attemptReservationTtlMs)
            : attemptReservationTtlMs;
        const reservation: AttemptReservation = {
          attemptId: input.attemptId,
          ...(input.runId !== undefined ? { runId: input.runId } : {}),
          ...(input.claimEpoch !== undefined ? { claimEpoch: input.claimEpoch } : {}),
          tokens: input.maxTokens,
          ...(input.maxCostUsd !== undefined ? { costUsd: input.maxCostUsd } : {}),
          ...(input.modelId !== undefined ? { modelId: input.modelId } : {}),
          state: 'active',
          reservedAtMs: nowMs,
          expiresAtMs: nowMs + reqTtlMs,
        };
        const updated = withAttemptReservations(
          { ...swept, firstActivityAtMs: swept.firstActivityAtMs ?? nowMs },
          {
            ...(swept.attemptReservations ?? {}),
            [input.attemptId]: reservation,
          }
        );
        try {
          await store.commit({
            writes: [
              {
                kind: 'put',
                collection: 'budget_ledgers',
                id: input.scopeId,
                data: updated as unknown as Record<string, unknown>,
                expectedVersion: ledgerDoc.version,
              },
            ],
          });
          return { ok: true, ledger: updated };
        } catch (err) {
          const conflict = err instanceof StoreError && err.code === 'CAS_CONFLICT';
          if (!conflict || attempt >= MAX_LEDGER_WRITE_ATTEMPTS) throw err;
          await casRetryDelay(attempt, `${ctx.runId ?? ctx.taskId ?? ctx.traceId}`);
        }
      }
    },

    async settleAttempt(ctx, scopeId, attemptId, usage) {
      if (scopeId === KILL_SWITCH_DOC_ID || (ctx.mode ?? 'live') !== 'live') return undefined;
      return chargeUsage(rt, ctx, scopeId, usage, usageDedupeKey(`attempt:${attemptId}`), undefined, attemptId);
    },

    async markAttemptUncertain(ctx, scopeId, attemptId, reason) {
      if (scopeId === KILL_SWITCH_DOC_ID || (ctx.mode ?? 'live') !== 'live') return;
      const store = handles.storeFor(ctx);
      for (let attempt = 1; ; attempt++) {
        const doc = await store.get<BudgetLedger>('budget_ledgers', scopeId);
        if (!doc?.data.attemptReservations || !Object.hasOwn(doc.data.attemptReservations, attemptId)) return;
        const swept = sweepAttempts(doc.data, ctx.nowMs());
        const existing = swept.attemptReservations![attemptId]!;
        const next = withAttemptReservations(swept, {
          ...swept.attemptReservations,
          [attemptId]: { ...existing, state: 'uncertain', uncertainReason: reason },
        });
        try {
          await store.commit({
            writes: [
              {
                kind: 'put',
                collection: 'budget_ledgers',
                id: scopeId,
                data: next as unknown as Record<string, unknown>,
                expectedVersion: doc.version,
              },
            ],
          });
          return;
        } catch (err) {
          const conflict = err instanceof StoreError && err.code === 'CAS_CONFLICT';
          if (!conflict || attempt >= MAX_LEDGER_WRITE_ATTEMPTS) throw err;
          await casRetryDelay(attempt, `${ctx.runId ?? ctx.taskId ?? ctx.traceId}`);
        }
      }
    },

    async releaseAttempt(ctx, scopeId, attemptId) {
      if (scopeId === KILL_SWITCH_DOC_ID) return;
      await releaseAttemptReservation(rt, ctx, scopeId, attemptId);
    },
  };
  return budgetPort;
}
