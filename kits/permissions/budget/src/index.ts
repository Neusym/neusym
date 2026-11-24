import {
  BUDGET_CONTRACT,
  BUDGET_EVENTS,
  BUDGET_PORT,
  budgetScopeFor,
  countableModelUsage,
  EVENT_BUDGET_EXCEEDED,
  EVENT_KILL_SWITCH_CHANGED,
  HALT_TOKENS_RESERVED,
  HALT_KILL_SWITCH_ACTIVE,
  type BudgetExceededPayload,
  type BudgetLedger,
  type BudgetLimits,
  type BudgetPort,
  type KillSwitchChangedPayload,
  type ModelUsageRecord,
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
import { EVENT_TASK_CHANGED, isTerminalTaskStatus, TASKS_EVENTS, type TaskChangedPayload } from '@nsym/contract-tasks';
import { TOOLS_POINTS, type ActionAuthorizeInput } from '@nsym/contract-tools';
import { StoreError, type KitDefinition, type KitManifest, type RuntimeContext } from '@nsym/sdk';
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
const MAX_LEDGER_WRITE_ATTEMPTS = 5;

interface KillSwitchDoc {
  scopeId: string;
  enabled: boolean;
  reason?: string;
}

export const budgetKit: KitDefinition = {
  manifest: BUDGET_KIT,
  contracts: {
    ports: [BUDGET_CONTRACT],
    points: [...EXECUTOR_POINTS, ...TOOLS_POINTS, ...DELEGATION_POINTS],
    events: [...BUDGET_EVENTS, ...EXECUTOR_EVENTS, ...TASKS_EVENTS],
  },
  create(handles, config) {
    const killSwitchDefault = config.killSwitchDefault as boolean;
    const reservationTtlMs = (config.tokenReservationTtlSeconds as number) * 1000;
    const maxTokensPerCall = (config.maxTokensPerCall as number) ?? 0;
    const defaultLimits = config.defaultLimits as BudgetLimits | undefined;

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

    /** Frees the tokens `runId` reserved on a scope (nothing to do when it holds none). */
    const releaseReservation = async (ctx: RuntimeContext, scopeId: string, runId: string | undefined): Promise<void> => {
      if (runId === undefined) return;
      const store = handles.storeFor(ctx);
      for (let attempt = 1; ; attempt++) {
        const doc = await store.get<BudgetLedger>('budget_ledgers', scopeId);
        if (!doc?.data.reservations?.[runId]) return;
        try {
          await store.commit({
            writes: [
              {
                kind: 'put',
                collection: 'budget_ledgers',
                id: scopeId,
                data: withReservations(doc.data, withoutReservation(doc.data.reservations, runId)) as unknown as Record<string, unknown>,
                expectedVersion: doc.version,
              },
            ],
          });
          return;
        } catch (err) {
          const conflict = err instanceof StoreError && err.code === 'CAS_CONFLICT';
          if (!conflict || attempt >= MAX_LEDGER_WRITE_ATTEMPTS) throw err;
        }
      }
    };

    /**
     * Adds one model call to a scope's ledger exactly once per `dedupeKey`. The dedupe key commits
     * with the ledger write, so a call recorded synchronously and later seen again as an event (or
     * redelivered) is skipped. Retries on a concurrent ledger write instead of failing.
     *
     * `settleRunId` is the run whose reservation the call used: it is freed in the same write, and
     * still freed when the call was already counted (its event got here first). Only the synchronous
     * charge settles: it runs right after the call, so it never frees a reservation for a later call.
     */
    const chargeUsage = async (
      ctx: RuntimeContext,
      scopeId: string,
      usage: Partial<ModelUsageRecord>,
      dedupeKey: string,
      settleRunId?: string
    ): Promise<BudgetLedger | undefined> => {
      const store = handles.storeFor(ctx);
      // contract review #2: only finite non-negative usage counts, so no figure lowers the ledger.
      const counted = countableModelUsage(usage);
      for (let attempt = 1; ; attempt++) {
        const doc = await store.get<BudgetLedger>('budget_ledgers', scopeId);
        if (!doc) return undefined;
        const next: BudgetLedger = withReservations(
          {
            ...doc.data,
            usedTokens: doc.data.usedTokens + counted.inputTokens + counted.outputTokens,
            usedCostUsd: doc.data.usedCostUsd + counted.costUsd,
          },
          withoutReservation(doc.data.reservations, settleRunId)
        );
        const wasExceeded = isUsageExceeded(doc.data);
        const exceeded = !wasExceeded && isUsageExceeded(next);
        const exceededPayload: BudgetExceededPayload = {
          scopeId,
          usedTokens: next.usedTokens,
          usedCostUsd: next.usedCostUsd,
        };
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
            events: exceeded
              ? [
                  {
                    type: EVENT_BUDGET_EXCEEDED,
                    source: BUDGET_KIT.id,
                    traceId: ctx.traceId,
                    payload: exceededPayload,
                  },
                ]
              : [],
          });
          if (!res.deduplicated) return next;
          if (settleRunId === undefined) return doc.data;
          await releaseReservation(ctx, scopeId, settleRunId);
          return (await store.get<BudgetLedger>('budget_ledgers', scopeId))?.data ?? doc.data;
        } catch (err) {
          const conflict = err instanceof StoreError && err.code === 'CAS_CONFLICT';
          if (!conflict || attempt >= MAX_LEDGER_WRITE_ATTEMPTS) throw err;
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
            ? { ...existing.data, limits: { ...limits } }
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
          }
        }
      },

      async getScopeBudget(ctx, scopeId) {
        const doc = await handles.storeFor(ctx).get<BudgetLedger>('budget_ledgers', scopeId);
        return doc?.data;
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

          if ((ctx.mode ?? 'live') !== 'live') {
            return { decision: 'abstain' };
          }

          // A model the engine knows no price for is recorded at $0, so maxCostUsd would never stop
          // it. The step is refused rather than left under a cap that cannot trip; configuring the
          // model's price on the engine binding lets it run.
          if (l.limits.maxCostUsd !== undefined && input?.modelUnpriced === true) {
            return {
              decision: 'deny',
              code: 'BUDGET_COST_UNPRICED',
              reason: `Scope "${scopeId}" caps cost at maxCostUsd ${l.limits.maxCostUsd}, but no price is known for the step's model; configure one on the model engine's binding.`,
            };
          }

          // §7 #13: the step's model call reserves what it may spend, in the same write as the step, so
          // runs sharing the scope never ask for the same tokens or money: its estimated input, an
          // output cap, and their cost when the model's prices are known. A reservation never freed
          // (a crashed call) lapses after `tokenReservationTtlSeconds`, and the run's own earlier one
          // is replaced.
          let reservations = l.reservations;
          if (ctx.runId !== undefined) {
            const nowMs = ctx.nowMs();
            const live = Object.fromEntries(
              Object.entries(l.reservations ?? {}).filter(
                ([runId, r]) => runId !== ctx.runId && nowMs - r.reservedAtMs < reservationTtlMs
              )
            );
            const inputTokens = estimatedInputOf(input);
            const prices = modelPricesOf(input);
            const held = Object.values(live);
            const heldTokens = held.reduce((n, r) => n + r.tokens, 0);
            const heldCostUsd = held.reduce((n, r) => n + (r.costUsd ?? 0), 0);
            const cap = outputCap(l, inputTokens, prices, heldTokens, heldCostUsd);
            if (cap !== undefined && cap.tokens < 1) {
              // Other runs' reservations are what is missing only if the call fits on an idle scope.
              const idle = outputCap(l, inputTokens, prices, 0, 0)!;
              if (idle.tokens >= 1) {
                return {
                  decision: 'deny',
                  code: HALT_TOKENS_RESERVED,
                  reason: `Scope "${scopeId}" cannot fit the step's model call (about ${inputTokens} input tokens) in the ${cap.limit === 'cost' ? 'cost' : 'tokens'} that other runs' model calls in flight have not reserved.`,
                };
              }
              // It never will: halting now spends nothing, where requeueing would wait for room that never comes.
              return idle.limit === 'cost'
                ? {
                    decision: 'deny',
                    code: 'BUDGET_COST_EXCEEDED',
                    reason: `Scope "${scopeId}" has too little of maxCostUsd (${l.limits.maxCostUsd}) left for the step's model call to read its estimated ${inputTokens} input tokens and write one.`,
                  }
                : {
                    decision: 'deny',
                    code: 'BUDGET_TOKENS_EXCEEDED',
                    reason: `Scope "${scopeId}" has ${l.limits.maxTokens! - l.usedTokens} of maxTokens (${l.limits.maxTokens}) left, too few for the step's model call to read its estimated ${inputTokens} input tokens and write one.`,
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

          const updated: BudgetLedger = withReservations({ ...l, usedSteps: l.usedSteps + 1 }, reservations);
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

          if (l.limits.maxActions !== undefined && l.usedActions >= l.limits.maxActions) {
            return {
              decision: 'deny',
              code: 'BUDGET_ACTIONS_EXCEEDED',
              reason: `Scope "${scopeId}" reached maxActions (${l.limits.maxActions}).`,
            };
          }

          if ((ctx.mode ?? 'live') !== 'live') {
            return { decision: 'abstain' };
          }

          const updated: BudgetLedger = { ...l, usedActions: l.usedActions + 1 };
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
