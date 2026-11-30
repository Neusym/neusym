import {
  countableModelUsage,
  EVENT_BUDGET_EXCEEDED,
  EVENT_BUDGET_THRESHOLD_REACHED,
  type AttemptReservation,
  type BudgetExceededPayload,
  type BudgetLedger,
  type BudgetLimitKind,
  type BudgetLimits,
  type BudgetThresholdReachedPayload,
  type ModelUsageRecord,
  type TokenReservation,
} from '@neusym/contract-budget';
import { StoreError, type EventInput, type RuntimeContext } from '@neusym/sdk';
import { BUDGET_KIT, MAX_LEDGER_WRITE_ATTEMPTS, USAGE_DEDUPE_TTL_MS } from './constants.js';
import { casRetryDelay, isVelocityExceeded, recordVelocitySpend } from './helpers.js';
import type { BudgetRuntime, ModelPrices } from './types.js';

/**
 * A scope's ledger. review #13: with `defaultLimits` configured, a scope nobody set a budget
 * for (a timer-resumed or delegated task, say) gets a fresh ledger with those limits, version 0,
 * which the first live step or action that writes it creates; without it, no ledger means no
 * limit.
 */
export const ledgerFor = async (
  rt: BudgetRuntime,
  store: { get<T>(collection: string, id: string): Promise<{ data: T; version: number } | undefined> },
  scopeId: string
): Promise<{ data: BudgetLedger; version: number } | undefined> => {
  const { defaultLimits } = rt;
  const doc = await store.get<BudgetLedger>('budget_ledgers', scopeId);
  if (doc) return doc;
  if (!defaultLimits) return undefined;
  return {
    data: { scopeId, limits: { ...defaultLimits }, usedSteps: 0, usedActions: 0, usedTokens: 0, usedCostUsd: 0 },
    version: 0,
  };
};

export const validateLimits = (limits: BudgetLimits): void => {
  for (const [name, value] of Object.entries(limits)) {
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new Error(`Budget limit "${name}" must be a finite non-negative number, got ${value}.`);
    }
    if (name === 'maxDurationMs' && value <= 0) {
      throw new Error(`Budget limit "maxDurationMs" must be a positive finite number, got ${value}.`);
    }
    if (name === 'velocityWindowMs' && value <= 0) {
      throw new Error(`Budget limit "velocityWindowMs" must be a positive finite number, got ${value}.`);
    }
  }
};

/**
 * The most output tokens a model call reading `inputTokens` may write on scope `l` beside what
 * other runs hold: the least that maxTokens, maxCostUsd (when the model's prices are known) and
 * maxTokensPerCall leave, with the limit that leaves it. `undefined` when none of them caps the call.
 */
export const outputCap = (
  rt: BudgetRuntime,
  l: BudgetLedger,
  inputTokens: number,
  prices: ModelPrices | undefined,
  heldTokens: number,
  heldCostUsd: number
): { tokens: number; limit: 'tokens' | 'cost' | 'perCall' } | undefined => {
  const { maxTokensPerCall } = rt;
  let cap: { tokens: number; limit: 'tokens' | 'cost' | 'perCall' } | undefined;
  const consider = (tokens: number, limit: 'tokens' | 'cost' | 'perCall'): void => {
    if (cap === undefined || tokens < cap.tokens) cap = { tokens, limit };
  };
  // review #63: maxTokensPerCall caps the calls of every budgeted scope, with or without maxTokens.
  if (maxTokensPerCall > 0) consider(maxTokensPerCall, 'perCall');
  if (l.limits.maxTokens !== undefined) {
    consider(l.limits.maxTokens - l.usedTokens - heldTokens - inputTokens, 'tokens');
  }
  if (l.limits.maxCostUsd !== undefined && prices !== undefined) {
    const left = l.limits.maxCostUsd - l.usedCostUsd - heldCostUsd - inputTokens * prices.inputUsdPerToken;
    if (left < 0) consider(0, 'cost');
    // The small margin keeps float division from landing just under a whole token count.
    else if (prices.outputUsdPerToken > 0) consider(Math.floor(left / prices.outputUsdPerToken + 1e-6), 'cost');
  }
  return cap;
};

export const isUsageExceeded = (l: BudgetLedger): boolean =>
  (l.limits.maxTokens !== undefined && l.usedTokens >= l.limits.maxTokens) ||
  (l.limits.maxCostUsd !== undefined && l.usedCostUsd >= l.limits.maxCostUsd);

/** `reservations` without `runId`'s, or `undefined` when nothing is left. */
export const withoutReservation = (
  reservations: BudgetLedger['reservations'],
  runId: string | undefined
): Record<string, TokenReservation> | undefined => {
  const rest = Object.fromEntries(Object.entries(reservations ?? {}).filter(([id]) => id !== runId));
  return Object.keys(rest).length > 0 ? rest : undefined;
};
export const withReservations = (ledger: BudgetLedger, reservations: BudgetLedger['reservations']): BudgetLedger => {
  const { reservations: _old, ...rest } = ledger;
  return reservations !== undefined ? { ...rest, reservations } : rest;
};
export const withoutAttemptReservation = (
  attempts: BudgetLedger['attemptReservations'],
  attemptId: string | undefined
): Record<string, AttemptReservation> | undefined => {
  const rest = Object.fromEntries(Object.entries(attempts ?? {}).filter(([id]) => id !== attemptId));
  return Object.keys(rest).length > 0 ? rest : undefined;
};
export const withAttemptReservations = (
  ledger: BudgetLedger,
  attemptReservations: BudgetLedger['attemptReservations']
): BudgetLedger => {
  const { attemptReservations: _old, ...rest } = ledger;
  return attemptReservations !== undefined ? { ...rest, attemptReservations } : rest;
};

/** Turns every expired `active` attempt reservation into `uncertain` (retaining its hold). */
export const sweepAttempts = (ledger: BudgetLedger, nowMs: number): BudgetLedger => {
  const raw = ledger.attemptReservations;
  if (!raw) return ledger;
  let changed = false;
  const next: Record<string, AttemptReservation> = {};
  for (const [id, att] of Object.entries(raw)) {
    if (att.state === 'active' && att.expiresAtMs <= nowMs) {
      changed = true;
      next[id] = { ...att, state: 'uncertain', uncertainReason: 'RESERVATION_EXPIRED' };
    } else {
      next[id] = att;
    }
  }
  return changed ? withAttemptReservations(ledger, next) : ledger;
};

/**
 * What a scope has set aside across both run-keyed reservations (live, excluding `exceptRunId`)
 * and per-attempt reservations (`active` and `uncertain`, reporting `uncertain` separately).
 */
export const held = (
  rt: BudgetRuntime,
  ledger: BudgetLedger,
  nowMs: number,
  exceptRunId?: string
): {
  readonly tokens: number;
  readonly costUsd: number;
  readonly uncertainTokens: number;
  readonly uncertainCostUsd: number;
} => {
  const { reservationTtlMs } = rt;
  let activeTokens = 0;
  let activeCostUsd = 0;
  for (const [runId, r] of Object.entries(ledger.reservations ?? {})) {
    if (runId !== exceptRunId && nowMs - r.reservedAtMs < reservationTtlMs) {
      activeTokens += r.tokens;
      activeCostUsd += r.costUsd ?? 0;
    }
  }
  let uncertainTokens = 0;
  let uncertainCostUsd = 0;
  for (const att of Object.values(ledger.attemptReservations ?? {})) {
    if (att.state === 'uncertain' || att.expiresAtMs <= nowMs) {
      uncertainTokens += att.tokens;
      uncertainCostUsd += att.costUsd ?? 0;
    } else {
      activeTokens += att.tokens;
      activeCostUsd += att.costUsd ?? 0;
    }
  }
  return {
    tokens: activeTokens + uncertainTokens,
    costUsd: activeCostUsd + uncertainCostUsd,
    uncertainTokens,
    uncertainCostUsd,
  };
};

/** Frees the tokens `runId` reserved on a scope (nothing to do when it holds none). */
export const releaseReservation = async (rt: BudgetRuntime, ctx: RuntimeContext, scopeId: string, runId: string | undefined): Promise<void> => {
  const { handles } = rt;
  if (runId === undefined) return;
  const store = handles.storeFor(ctx);
  for (let attempt = 1; ; attempt++) {
    const doc = await store.get<BudgetLedger>('budget_ledgers', scopeId);
    if (!doc?.data.reservations?.[runId]) return;
    const swept = sweepAttempts(doc.data, ctx.nowMs());
    try {
      await store.commit({
        writes: [
          {
            kind: 'put',
            collection: 'budget_ledgers',
            id: scopeId,
            data: withReservations(swept, withoutReservation(swept.reservations, runId)) as unknown as Record<string, unknown>,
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
};

export const releaseAttemptReservation = async (
  rt: BudgetRuntime,
  ctx: RuntimeContext,
  scopeId: string,
  attemptId: string
): Promise<void> => {
  const { handles } = rt;
  const store = handles.storeFor(ctx);
  for (let attempt = 1; ; attempt++) {
    const doc = await store.get<BudgetLedger>('budget_ledgers', scopeId);
    if (!doc?.data.attemptReservations || !Object.hasOwn(doc.data.attemptReservations, attemptId)) return;
    const swept = sweepAttempts(doc.data, ctx.nowMs());
    const next = withAttemptReservations(
      swept,
      withoutAttemptReservation(swept.attemptReservations, attemptId)
    );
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
};

/**
 * Adds one model call to a scope's ledger exactly once per `dedupeKey`. The dedupe key commits
 * with the ledger write, so a call recorded synchronously and later seen again as an event (or
 * redelivered) is skipped. Retries on a concurrent ledger write instead of failing.
 */
export const chargeUsage = async (
  rt: BudgetRuntime,
  ctx: RuntimeContext,
  scopeId: string,
  usage: Partial<ModelUsageRecord>,
  dedupeKey: string,
  settleRunId?: string,
  settleAttemptId?: string
): Promise<BudgetLedger | undefined> => {
  const { handles, warningThresholdRatio, defaultLimits, trackUnbudgetedScopes } = rt;
  const store = handles.storeFor(ctx);
  // contract review #2: only finite non-negative usage counts, so no figure lowers the ledger.
  const counted = countableModelUsage(usage);
  for (let attempt = 1; ; attempt++) {
    const existingDoc = await store.get<BudgetLedger>('budget_ledgers', scopeId);
    const doc =
      existingDoc ??
      (defaultLimits
        ? {
            data: {
              scopeId,
              limits: { ...defaultLimits },
              usedSteps: 0,
              usedActions: 0,
              usedTokens: 0,
              usedCostUsd: 0,
            },
            version: 0,
          }
        : trackUnbudgetedScopes
          ? {
              data: {
                scopeId,
                limits: {},
                usedSteps: 0,
                usedActions: 0,
                usedTokens: 0,
                usedCostUsd: 0,
              },
              version: 0,
            }
          : undefined);
    if (!doc) return undefined;
    const nowMs = ctx.nowMs();
    const swept = sweepAttempts(doc.data, nowMs);
    const nextVelocityBuckets = recordVelocitySpend(swept.spendWindowBuckets, swept.limits, nowMs, counted.costUsd);
    const { spendWindowBuckets: _prevBuckets, ...sweptWithoutBuckets } = swept;
    let next: BudgetLedger = withReservations(
      {
        ...sweptWithoutBuckets,
        usedTokens: swept.usedTokens + counted.inputTokens + counted.outputTokens,
        usedCostUsd: swept.usedCostUsd + counted.costUsd,
        firstActivityAtMs: swept.firstActivityAtMs ?? nowMs,
        ...(nextVelocityBuckets !== undefined ? { spendWindowBuckets: nextVelocityBuckets } : {}),
      },
      withoutReservation(swept.reservations, settleRunId)
    );
    if (settleAttemptId !== undefined) {
      next = withAttemptReservations(
        next,
        withoutAttemptReservation(next.attemptReservations, settleAttemptId)
      );
    }
    const wasExceeded = isUsageExceeded(swept) || isVelocityExceeded(swept, nowMs);
    const exceeded = !wasExceeded && (isUsageExceeded(next) || isVelocityExceeded(next, nowMs));
    const exceededPayload: BudgetExceededPayload = {
      scopeId,
      usedTokens: next.usedTokens,
      usedCostUsd: next.usedCostUsd,
    };
    const events: EventInput[] = [];
    if (warningThresholdRatio > 0 && warningThresholdRatio < 1 && !exceeded) {
      const checkThreshold = (limitKind: BudgetLimitKind, prevUsed: number, nextUsed: number, limit?: number) => {
        if (limit === undefined || limit <= 0) return;
        const threshold = limit * warningThresholdRatio;
        if (prevUsed < threshold && nextUsed >= threshold && nextUsed < limit) {
          const payload: BudgetThresholdReachedPayload = {
            scopeId,
            limitKind,
            ratio: nextUsed / limit,
            used: nextUsed,
            limit,
          };
          events.push({
            type: EVENT_BUDGET_THRESHOLD_REACHED,
            source: BUDGET_KIT.id,
            traceId: ctx.traceId,
            payload,
          });
        }
      };
      checkThreshold('tokens', swept.usedTokens, next.usedTokens, next.limits.maxTokens);
      checkThreshold('cost', swept.usedCostUsd, next.usedCostUsd, next.limits.maxCostUsd);
    }
    if (exceeded) {
      events.push({
        type: EVENT_BUDGET_EXCEEDED,
        source: BUDGET_KIT.id,
        traceId: ctx.traceId,
        payload: exceededPayload,
      });
    }
    try {
      const res = await store.commit({
        dedupeKey: { key: dedupeKey, ttlMs: USAGE_DEDUPE_TTL_MS },
        writes: [
          {
            kind: 'put',
            collection: 'budget_ledgers',
            id: scopeId,
            data: next as unknown as Record<string, unknown>,
            expectedVersion: doc.version,
          },
        ],
        events,
      });
      if (!res.deduplicated) return next;
      if (settleRunId !== undefined) await releaseReservation(rt, ctx, scopeId, settleRunId);
      if (settleAttemptId !== undefined) await releaseAttemptReservation(rt, ctx, scopeId, settleAttemptId);
      if (settleRunId === undefined && settleAttemptId === undefined) return swept;
      const refreshed = (await store.get<BudgetLedger>('budget_ledgers', scopeId))?.data;
      return refreshed ? sweepAttempts(refreshed, ctx.nowMs()) : swept;
    } catch (err) {
      const conflict = err instanceof StoreError && err.code === 'CAS_CONFLICT';
      if (!conflict || attempt >= MAX_LEDGER_WRITE_ATTEMPTS) throw err;
      await casRetryDelay(attempt, `${ctx.runId ?? ctx.taskId ?? ctx.traceId}`);
    }
  }
};

export const usageDedupeKey = (usageKey: string): string => `budget:usage:${usageKey}`;
