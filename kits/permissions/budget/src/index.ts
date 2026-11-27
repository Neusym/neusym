import {
  BUDGET_CONTRACT,
  BUDGET_EVENTS,
  BUDGET_PORT,
  budgetScopeFor,
  CODE_BUDGET_SCOPE_NOT_FOUND,
  countableModelUsage,
  EVENT_BUDGET_EXCEEDED,
  EVENT_BUDGET_THRESHOLD_REACHED,
  EVENT_KILL_SWITCH_CHANGED,
  HALT_BUDGET_DURATION_EXCEEDED,
  HALT_TOKENS_RESERVED,
  HALT_KILL_SWITCH_ACTIVE,
  type AttemptReservation,
  type BudgetExceededPayload,
  type BudgetLedger,
  type BudgetLimitKind,
  type BudgetLimits,
  type BudgetPort,
  type BudgetThresholdReachedPayload,
  type KillSwitchChangedPayload,
  type ModelUsageRecord,
  type ReserveAttemptInput,
  type ReserveAttemptResult,
  type TokenReservation,
} from '@nsym/contract-budget';
import {
  EVENT_MODEL_CALLED,
  EXECUTOR_EVENTS,
  EXECUTOR_POINTS,
  type HarnessStepInput,
  type ModelCalledPayload,
} from '@nsym/contract-executor';
import { DELEGATION_POINTS, type DelegationSpawnInput } from '@nsym/contract-delegation';
import {
  EVENT_TASK_CHANGED,
  isTerminalTaskStatus,
  TASKS_CONTRACT,
  TASKS_EVENTS,
  TASKS_PORT,
  type TaskChangedPayload,
  type TasksPort,
} from '@nsym/contract-tasks';
import { TOOLS_POINTS, type ActionAuthorizeInput } from '@nsym/contract-tools';
import { stableHash, StoreError, type EventInput, type KitDefinition, type KitManifest, type RuntimeContext } from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const BUDGET_KIT: KitManifest = kitJson as KitManifest;

type ModelPrices = NonNullable<HarnessStepInput['modelPrices']>;

/** The step's estimated input tokens as a whole non-negative count (0 when absent or invalid). */
function estimatedInputOf(input: HarnessStepInput | undefined): number {
  const n = input?.estimatedInputTokens;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.ceil(n) : 0;
}

/** The step's model prices, or `undefined` when absent or not finite non-negative numbers. */
function modelPricesOf(input: HarnessStepInput | undefined): ModelPrices | undefined {
  const p = input?.modelPrices;
  const valid = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  return p !== undefined && valid(p.inputUsdPerToken) && valid(p.outputUsdPerToken) ? p : undefined;
}

const KILL_SWITCH_DOC_ID = '__kill_switch__';
/** How long a counted model call is remembered, so a repeat (or its event) is not counted twice. */
const USAGE_DEDUPE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Ledger updates are optimistic: a concurrent writer causes a re-read and retry, this many times. */
const MAX_LEDGER_WRITE_ATTEMPTS = 24;

async function casRetryDelay(attempt: number, seed: string): Promise<void> {
  const capMs = Math.min(150, 25 * Math.pow(1.5, Math.min(Math.max(0, attempt - 1), 6)));
  const bucket = parseInt(stableHash([seed, attempt]).slice(0, 8), 16) / 0x1_0000_0000;
  const delayMs = 2 + Math.floor(bucket * Math.max(1, capMs - 1));
  await new Promise<void>((resolve) => {
    setTimeout(resolve, delayMs);
  });
}

function hasAnyLimit(limits: BudgetLimits): boolean {
  return (
    limits.maxSteps !== undefined ||
    limits.maxActions !== undefined ||
    limits.maxTokens !== undefined ||
    limits.maxCostUsd !== undefined ||
    limits.maxDurationMs !== undefined
  );
}

function isDurationExceeded(l: BudgetLedger, nowMs: number): boolean {
  return (
    l.limits.maxDurationMs !== undefined &&
    l.firstActivityAtMs !== undefined &&
    nowMs - l.firstActivityAtMs >= l.limits.maxDurationMs
  );
}

interface KillSwitchDoc {
  scopeId: string;
  enabled: boolean;
  reason?: string;
}

export const budgetKit: KitDefinition = {
  manifest: BUDGET_KIT,
  contracts: {
    ports: [BUDGET_CONTRACT, TASKS_CONTRACT],
    points: [...EXECUTOR_POINTS, ...TOOLS_POINTS, ...DELEGATION_POINTS],
    events: [...BUDGET_EVENTS, ...EXECUTOR_EVENTS, ...TASKS_EVENTS],
  },
  create(handles, config) {
    const killSwitchDefault = config.killSwitchDefault as boolean;
    const reservationTtlMs = (config.tokenReservationTtlSeconds as number) * 1000;
    const attemptReservationTtlMs = ((config.attemptReservationTtlSeconds as number | undefined) ?? 900) * 1000;
    const maxTokensPerCall = (config.maxTokensPerCall as number) ?? 0;
    const warningThresholdRatio =
      typeof config.warningThresholdRatio === 'number' && Number.isFinite(config.warningThresholdRatio)
        ? config.warningThresholdRatio
        : 0.8;
    const defaultLimits = config.defaultLimits as BudgetLimits | undefined;
    const trackUnbudgetedScopes = (config.trackUnbudgetedScopes as boolean | undefined) ?? true;

    /**
     * A scope's ledger. review #13: with `defaultLimits` configured, a scope nobody set a budget
     * for (a timer-resumed or delegated task, say) gets a fresh ledger with those limits, version 0,
     * which the first live step or action that writes it creates; without it, no ledger means no
     * limit.
     */
    const ledgerFor = async (
      store: { get<T>(collection: string, id: string): Promise<{ data: T; version: number } | undefined> },
      scopeId: string
    ): Promise<{ data: BudgetLedger; version: number } | undefined> => {
      const doc = await store.get<BudgetLedger>('budget_ledgers', scopeId);
      if (doc) return doc;
      if (!defaultLimits) return undefined;
      return {
        data: { scopeId, limits: { ...defaultLimits }, usedSteps: 0, usedActions: 0, usedTokens: 0, usedCostUsd: 0 },
        version: 0,
      };
    };

    const validateLimits = (limits: BudgetLimits): void => {
      for (const [name, value] of Object.entries(limits)) {
        if (value === undefined) continue;
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
          throw new Error(`Budget limit "${name}" must be a finite non-negative number, got ${value}.`);
        }
        if (name === 'maxDurationMs' && value <= 0) {
          throw new Error(`Budget limit "maxDurationMs" must be a positive finite number, got ${value}.`);
        }
      }
    };

    /**
     * The most output tokens a model call reading `inputTokens` may write on scope `l` beside what
     * other runs hold: the least that maxTokens, maxCostUsd (when the model's prices are known) and
     * maxTokensPerCall leave, with the limit that leaves it. `undefined` when none of them caps the call.
     */
    const outputCap = (
      l: BudgetLedger,
      inputTokens: number,
      prices: ModelPrices | undefined,
      heldTokens: number,
      heldCostUsd: number
    ): { tokens: number; limit: 'tokens' | 'cost' | 'perCall' } | undefined => {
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

    const isUsageExceeded = (l: BudgetLedger): boolean =>
      (l.limits.maxTokens !== undefined && l.usedTokens >= l.limits.maxTokens) ||
      (l.limits.maxCostUsd !== undefined && l.usedCostUsd >= l.limits.maxCostUsd);

    /** `reservations` without `runId`'s, or `undefined` when nothing is left. */
    const withoutReservation = (
      reservations: BudgetLedger['reservations'],
      runId: string | undefined
    ): Record<string, TokenReservation> | undefined => {
      const rest = Object.fromEntries(Object.entries(reservations ?? {}).filter(([id]) => id !== runId));
      return Object.keys(rest).length > 0 ? rest : undefined;
    };
    const withReservations = (ledger: BudgetLedger, reservations: BudgetLedger['reservations']): BudgetLedger => {
      const { reservations: _old, ...rest } = ledger;
      return reservations !== undefined ? { ...rest, reservations } : rest;
    };
    const withoutAttemptReservation = (
      attempts: BudgetLedger['attemptReservations'],
      attemptId: string | undefined
    ): Record<string, AttemptReservation> | undefined => {
      const rest = Object.fromEntries(Object.entries(attempts ?? {}).filter(([id]) => id !== attemptId));
      return Object.keys(rest).length > 0 ? rest : undefined;
    };
    const withAttemptReservations = (
      ledger: BudgetLedger,
      attemptReservations: BudgetLedger['attemptReservations']
    ): BudgetLedger => {
      const { attemptReservations: _old, ...rest } = ledger;
      return attemptReservations !== undefined ? { ...rest, attemptReservations } : rest;
    };

    /** Turns every expired `active` attempt reservation into `uncertain` (retaining its hold). */
    const sweepAttempts = (ledger: BudgetLedger, nowMs: number): BudgetLedger => {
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
    const held = (
      ledger: BudgetLedger,
      nowMs: number,
      exceptRunId?: string
    ): {
      readonly tokens: number;
      readonly costUsd: number;
      readonly uncertainTokens: number;
      readonly uncertainCostUsd: number;
    } => {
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
    const releaseReservation = async (ctx: RuntimeContext, scopeId: string, runId: string | undefined): Promise<void> => {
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

    const releaseAttemptReservation = async (
      ctx: RuntimeContext,
      scopeId: string,
      attemptId: string
    ): Promise<void> => {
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
    const chargeUsage = async (
      ctx: RuntimeContext,
      scopeId: string,
      usage: Partial<ModelUsageRecord>,
      dedupeKey: string,
      settleRunId?: string,
      settleAttemptId?: string
    ): Promise<BudgetLedger | undefined> => {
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
        let next: BudgetLedger = withReservations(
          {
            ...swept,
            usedTokens: swept.usedTokens + counted.inputTokens + counted.outputTokens,
            usedCostUsd: swept.usedCostUsd + counted.costUsd,
            firstActivityAtMs: swept.firstActivityAtMs ?? nowMs,
          },
          withoutReservation(swept.reservations, settleRunId)
        );
        if (settleAttemptId !== undefined) {
          next = withAttemptReservations(
            next,
            withoutAttemptReservation(next.attemptReservations, settleAttemptId)
          );
        }
        const wasExceeded = isUsageExceeded(swept);
        const exceeded = !wasExceeded && isUsageExceeded(next);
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
          if (settleRunId !== undefined) await releaseReservation(ctx, scopeId, settleRunId);
          if (settleAttemptId !== undefined) await releaseAttemptReservation(ctx, scopeId, settleAttemptId);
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

    const usageDedupeKey = (usageKey: string): string => `budget:usage:${usageKey}`;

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
        return chargeUsage(ctx, scopeId, usage, usageDedupeKey(usageKey), ctx.runId);
      },

      async releaseTokenReservation(ctx, scopeId) {
        if (scopeId === KILL_SWITCH_DOC_ID) return;
        await releaseReservation(ctx, scopeId, ctx.runId);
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
              code: 'FENCE_UNVERIFIABLE',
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
          const ledgerDoc = await ledgerFor(store, input.scopeId);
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
          if (swept.limits.maxCostUsd !== undefined && (input.maxCostUsd === undefined || input.maxCostUsd <= 0)) {
            return {
              ok: false,
              code: 'BUDGET_COST_UNPRICED',
              reason: `Scope "${input.scopeId}" caps cost at maxCostUsd ${swept.limits.maxCostUsd}, but attempt "${input.attemptId}" supplied no positive maxCostUsd.`,
            };
          }

          const h = held(swept, nowMs);
          if (swept.limits.maxTokens !== undefined) {
            if (swept.usedTokens + h.uncertainTokens + input.maxTokens > swept.limits.maxTokens) {
              return {
                ok: false,
                code: 'BUDGET_TOKENS_EXCEEDED',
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
                code: 'BUDGET_COST_EXCEEDED',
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
        return chargeUsage(ctx, scopeId, usage, usageDedupeKey(`attempt:${attemptId}`), undefined, attemptId);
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
        await releaseAttemptReservation(ctx, scopeId, attemptId);
      },
    };

    return {
      ports: { [BUDGET_PORT]: budgetPort },
      guards: {
        'step-budget': async ({ ctx, store }, input: HarnessStepInput) => {
          const ksDoc = await store.get<KillSwitchDoc>('budget_ledgers', KILL_SWITCH_DOC_ID);
          const killed = ksDoc ? ksDoc.data.enabled : killSwitchDefault;
          if (killed) {
            return {
              decision: 'deny',
              code: HALT_KILL_SWITCH_ACTIVE,
              reason: 'Kill switch is active: new model calls and steps are halted.',
            };
          }

          const scopeId = budgetScopeFor({ goalId: input?.goalId, scopeId: input?.scopeId, taskId: input?.taskId ?? ctx.taskId });
          if (!scopeId) return { decision: 'abstain' };

          const ledgerDoc = await ledgerFor(store, scopeId);
          if (!ledgerDoc) return { decision: 'abstain' };
          const l = ledgerDoc.data;
          if (!hasAnyLimit(l.limits)) return { decision: 'abstain' };

          if (l.limits.maxSteps !== undefined && l.usedSteps >= l.limits.maxSteps) {
            return {
              decision: 'deny',
              code: 'BUDGET_STEPS_EXCEEDED',
              reason: `Scope "${scopeId}" reached maxSteps (${l.limits.maxSteps}).`,
            };
          }
          if (l.limits.maxTokens !== undefined && l.usedTokens >= l.limits.maxTokens) {
            return {
              decision: 'deny',
              code: 'BUDGET_TOKENS_EXCEEDED',
              reason: `Scope "${scopeId}" reached maxTokens (${l.limits.maxTokens}).`,
            };
          }
          if (l.limits.maxCostUsd !== undefined && l.usedCostUsd >= l.limits.maxCostUsd) {
            return {
              decision: 'deny',
              code: 'BUDGET_COST_EXCEEDED',
              reason: `Scope "${scopeId}" reached maxCostUsd (${l.limits.maxCostUsd}).`,
            };
          }
          if (isDurationExceeded(l, ctx.nowMs())) {
            return {
              decision: 'deny',
              code: HALT_BUDGET_DURATION_EXCEEDED,
              reason: `Scope "${scopeId}" reached maxDurationMs (${l.limits.maxDurationMs}).`,
            };
          }

          if ((ctx.mode ?? 'live') !== 'live') {
            return { decision: 'abstain' };
          }

          const nowMs = ctx.nowMs();
          const swept = sweepAttempts(l, nowMs);

          // A model the engine knows no price for is recorded at $0, so maxCostUsd would never stop
          // it. The step is refused rather than left under a cap that cannot trip; configuring the
          // model's price on the engine binding lets it run.
          if (!input?.skipReservation && swept.limits.maxCostUsd !== undefined && input?.modelUnpriced === true) {
            return {
              decision: 'deny',
              code: 'BUDGET_COST_UNPRICED',
              reason: `Scope "${scopeId}" caps cost at maxCostUsd ${swept.limits.maxCostUsd}, but no price is known for the step's model; configure one on the model engine's binding.`,
            };
          }

          // §7 #13: the step's model call reserves what it may spend, in the same write as the step, so
          // runs sharing the scope never ask for the same tokens or money: its estimated input, an
          // output cap, and their cost when the model's prices are known. When `skipReservation` is
          // true (no model call, or delegated proxy billing), drop the run's own earlier reservation
          // and count only the step.
          let reservations = swept.reservations;
          if (input?.skipReservation === true) {
            reservations = withoutReservation(swept.reservations, ctx.runId);
          } else if (ctx.runId !== undefined) {
            const live = Object.fromEntries(
              Object.entries(swept.reservations ?? {}).filter(
                ([runId, r]) => runId !== ctx.runId && nowMs - r.reservedAtMs < reservationTtlMs
              )
            );
            const inputTokens = estimatedInputOf(input);
            const prices = modelPricesOf(input);
            const h = held(swept, nowMs, ctx.runId);
            const cap = outputCap(swept, inputTokens, prices, h.tokens, h.costUsd);
            if (cap !== undefined && cap.tokens < 1) {
              // Other runs' active reservations are what is missing only if the call fits beside used + uncertain.
              const withoutActive = outputCap(swept, inputTokens, prices, h.uncertainTokens, h.uncertainCostUsd)!;
              if (withoutActive.tokens >= 1) {
                return {
                  decision: 'deny',
                  code: HALT_TOKENS_RESERVED,
                  reason: `Scope "${scopeId}" cannot fit the step's model call (about ${inputTokens} input tokens) in the ${cap.limit === 'cost' ? 'cost' : 'tokens'} that other runs' model calls in flight have not reserved.`,
                };
              }
              // It never will: halting now spends nothing, where requeueing would wait for room that never comes.
              return withoutActive.limit === 'cost'
                ? {
                    decision: 'deny',
                    code: 'BUDGET_COST_EXCEEDED',
                    reason: `Scope "${scopeId}" has too little of maxCostUsd (${swept.limits.maxCostUsd}) left for the step's model call to read its estimated ${inputTokens} input tokens and write one.`,
                  }
                : {
                    decision: 'deny',
                    code: 'BUDGET_TOKENS_EXCEEDED',
                    reason: `Scope "${scopeId}" has ${swept.limits.maxTokens! - swept.usedTokens} of maxTokens (${swept.limits.maxTokens}) left, too few for the step's model call to read its estimated ${inputTokens} input tokens and write one.`,
                  };
            }
            if (cap !== undefined) {
              const reservation: TokenReservation = {
                tokens: inputTokens + cap.tokens,
                ...(inputTokens > 0 ? { inputTokens } : {}),
                ...(prices !== undefined
                  ? { costUsd: inputTokens * prices.inputUsdPerToken + cap.tokens * prices.outputUsdPerToken }
                  : {}),
                step: input?.step ?? 0,
                reservedAtMs: nowMs,
              };
              reservations = { ...live, [ctx.runId]: reservation };
            }
          }

          const updated: BudgetLedger = withReservations(
            { ...swept, usedSteps: swept.usedSteps + 1, firstActivityAtMs: swept.firstActivityAtMs ?? nowMs },
            reservations
          );
          const stepsHitLimit = l.limits.maxSteps !== undefined && l.usedSteps < l.limits.maxSteps && updated.usedSteps >= l.limits.maxSteps;
          return {
            decision: 'abstain',
            commitWrites: [
              {
                kind: 'put',
                collection: 'budget_ledgers',
                id: scopeId,
                data: updated as unknown as Record<string, unknown>,
                expectedVersion: ledgerDoc.version,
              },
            ],
            ...(stepsHitLimit
              ? {
                  commitEvents: [
                    {
                      type: EVENT_BUDGET_EXCEEDED,
                      source: BUDGET_KIT.id,
                      traceId: ctx.traceId,
                      payload: {
                        scopeId,
                        usedTokens: updated.usedTokens,
                        usedCostUsd: updated.usedCostUsd,
                      } satisfies BudgetExceededPayload,
                    },
                  ],
                }
              : {}),
          };
        },

        'action-budget': async ({ ctx, store }, proposal: ActionAuthorizeInput) => {
          const ksDoc = await store.get<KillSwitchDoc>('budget_ledgers', KILL_SWITCH_DOC_ID);
          const killed = ksDoc ? ksDoc.data.enabled : killSwitchDefault;
          // Kill switch stops new write actions while read-only lookups can still continue
          if (killed && proposal.effect !== 'read') {
            return {
              decision: 'deny',
              code: HALT_KILL_SWITCH_ACTIVE,
              reason: `Kill switch is active: "${proposal.toolName}" (${proposal.effect}) denied.`,
            };
          }

          const scopeId = budgetScopeFor({ goalId: proposal.goalId, scopeId: proposal.scopeId, taskId: ctx.taskId });
          if (!scopeId) return { decision: 'abstain' };

          const ledgerDoc = await ledgerFor(store, scopeId);
          if (!ledgerDoc) return { decision: 'abstain' };
          const l = ledgerDoc.data;
          if (!hasAnyLimit(l.limits)) return { decision: 'abstain' };

          if (l.limits.maxActions !== undefined && l.usedActions >= l.limits.maxActions) {
            return {
              decision: 'deny',
              code: 'BUDGET_ACTIONS_EXCEEDED',
              reason: `Scope "${scopeId}" reached maxActions (${l.limits.maxActions}).`,
            };
          }
          if (isDurationExceeded(l, ctx.nowMs())) {
            return {
              decision: 'deny',
              code: HALT_BUDGET_DURATION_EXCEEDED,
              reason: `Scope "${scopeId}" reached maxDurationMs (${l.limits.maxDurationMs}).`,
            };
          }

          if ((ctx.mode ?? 'live') !== 'live') {
            return { decision: 'abstain' };
          }

          const nowMs = ctx.nowMs();
          const updated: BudgetLedger = {
            ...l,
            usedActions: l.usedActions + 1,
            firstActivityAtMs: l.firstActivityAtMs ?? nowMs,
          };
          const actionsHitLimit =
            l.limits.maxActions !== undefined && l.usedActions < l.limits.maxActions && updated.usedActions >= l.limits.maxActions;
          return {
            decision: 'abstain',
            commitWrites: [
              {
                kind: 'put',
                collection: 'budget_ledgers',
                id: scopeId,
                data: updated as unknown as Record<string, unknown>,
                expectedVersion: ledgerDoc.version,
              },
            ],
            ...(actionsHitLimit
              ? {
                  commitEvents: [
                    {
                      type: EVENT_BUDGET_EXCEEDED,
                      source: BUDGET_KIT.id,
                      traceId: ctx.traceId,
                      payload: {
                        scopeId,
                        usedTokens: updated.usedTokens,
                        usedCostUsd: updated.usedCostUsd,
                      } satisfies BudgetExceededPayload,
                    },
                  ],
                }
              : {}),
          };
        },

        'delegation-budget': async ({ ctx, store }, input: DelegationSpawnInput) => {
          // This kit is the authority for spawning: the kill switch stops new sub-tasks like new steps.
          const ksDoc = await store.get<KillSwitchDoc>('budget_ledgers', KILL_SWITCH_DOC_ID);
          if (ksDoc ? ksDoc.data.enabled : killSwitchDefault) {
            return {
              decision: 'deny',
              code: HALT_KILL_SWITCH_ACTIVE,
              reason: 'Kill switch is active: sub-task admission is halted.',
            };
          }
          const scopeId = budgetScopeFor({ goalId: input?.goalId, scopeId: input?.scopeId, taskId: input?.taskId ?? ctx.taskId });
          if (!scopeId) return { decision: 'allow' };
          const ledgerDoc = await ledgerFor(store, scopeId);
          if (!ledgerDoc) return { decision: 'allow' };
          const l = ledgerDoc.data;
          if (isDurationExceeded(l, ctx.nowMs())) {
            return {
              decision: 'deny',
              code: HALT_BUDGET_DURATION_EXCEEDED,
              reason: `Parent scope "${scopeId}" wall-clock duration budget exhausted; sub-task admission blocked.`,
            };
          }
          if (
            (l.limits.maxSteps !== undefined && l.usedSteps >= l.limits.maxSteps) ||
            (l.limits.maxActions !== undefined && l.usedActions >= l.limits.maxActions) ||
            (l.limits.maxTokens !== undefined && l.usedTokens >= l.limits.maxTokens) ||
            (l.limits.maxCostUsd !== undefined && l.usedCostUsd >= l.limits.maxCostUsd)
          ) {
            return {
              decision: 'deny',
              code: 'BUDGET_EXCEEDED',
              reason: `Parent scope "${scopeId}" budget exhausted; sub-task admission blocked.`,
            };
          }
          return { decision: 'allow' };
        },
      },
      events: {
        [EVENT_MODEL_CALLED]: async (ev, ctx) => {
          if ((ev.mode ?? 'live') !== 'live') return;
          const p = (ev.payload ?? {}) as Partial<ModelCalledPayload>;
          // External proxy billing: the proxy charged and settled the call directly.
          if (p.billingDelegated === true) return;
          // Failed calls that spent zero tokens and zero cost do not mutate the ledger.
          if (p.status === 'error' && (p.inputTokens ?? 0) === 0 && (p.outputTokens ?? 0) === 0 && (p.costUsd ?? 0) === 0) {
            return;
          }
          const scopeId = budgetScopeFor(p);
          if (!scopeId || scopeId === KILL_SWITCH_DOC_ID) return;
          // Delivery is at-least-once. An event that carries a usage key shares the dedupe key of the
          // synchronous `recordModelUsage` call for the same model call; older events fall back to
          // their event id.
          const dedupeKey = p.usageKey ? usageDedupeKey(p.usageKey) : `budget:${EVENT_MODEL_CALLED}:${ev.id}`;
          await chargeUsage(ctx, scopeId, p, dedupeKey);
        },
        /**
         * A run that ended (finished, halted, failed, or was fenced off by a terminal transition)
         * makes no more model calls: whatever its last step reserved is freed now rather than when
         * it lapses after `tokenReservationTtlSeconds`.
         */
        [EVENT_TASK_CHANGED]: async (ev, ctx) => {
          const p = (ev.payload ?? {}) as Partial<TaskChangedPayload>;
          if (typeof p.runId !== 'string' || typeof p.taskId !== 'string' || p.status === undefined) return;
          if (!isTerminalTaskStatus(p.status)) return;
          const scopeId = budgetScopeFor({ goalId: p.goalId, scopeId: p.scopeId, taskId: p.taskId });
          if (!scopeId || scopeId === KILL_SWITCH_DOC_ID) return;
          await releaseReservation(ctx, scopeId, p.runId);
        },
      },
    };
  },
};

export function createBudgetKit(): KitDefinition {
  return budgetKit;
}

export default budgetKit;
