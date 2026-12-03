import {
  budgetScopeFor,
  CODE_BUDGET_EXCEEDED,
  EVENT_BUDGET_EXCEEDED,
  HALT_BUDGET_ACTIONS_EXCEEDED,
  HALT_BUDGET_COST_EXCEEDED,
  HALT_BUDGET_COST_UNPRICED,
  HALT_BUDGET_DURATION_EXCEEDED,
  HALT_BUDGET_STEPS_EXCEEDED,
  HALT_BUDGET_TOKENS_EXCEEDED,
  HALT_BUDGET_VELOCITY_EXCEEDED,
  HALT_KILL_SWITCH_ACTIVE,
  HALT_TOKENS_RESERVED,
  type BudgetExceededPayload,
  type BudgetLedger,
  type TokenReservation,
} from '@neusym/contract-budget';
import type { DelegationSpawnInput } from '@neusym/contract-delegation';
import type { HarnessStepInput } from '@neusym/contract-executor';
import type { ActionAuthorizeInput } from '@neusym/contract-tools';
import type { KitInstance } from '@neusym/sdk';
import { BUDGET_KIT, KILL_SWITCH_DOC_ID } from './constants.js';
import { estimatedInputOf, hasAnyLimit, isDurationExceeded, isVelocityExceeded, modelPricesOf } from './helpers.js';
import { held, ledgerFor, outputCap, sweepAttempts, withoutReservation, withReservations } from './ledger.js';
import type { BudgetRuntime, KillSwitchDoc } from './types.js';

export function createBudgetGuards(rt: BudgetRuntime): NonNullable<KitInstance['guards']> {
  const { killSwitchDefault, reservationTtlMs } = rt;
  return {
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

      const ledgerDoc = await ledgerFor(rt, store, scopeId);
      if (!ledgerDoc) return { decision: 'abstain' };
      const l = ledgerDoc.data;
      if (!hasAnyLimit(l.limits)) return { decision: 'abstain' };

      if (l.limits.maxSteps !== undefined && l.usedSteps >= l.limits.maxSteps) {
        return {
          decision: 'deny',
          code: HALT_BUDGET_STEPS_EXCEEDED,
          reason: `Scope "${scopeId}" reached maxSteps (${l.limits.maxSteps}).`,
        };
      }
      if (l.limits.maxTokens !== undefined && l.usedTokens >= l.limits.maxTokens) {
        return {
          decision: 'deny',
          code: HALT_BUDGET_TOKENS_EXCEEDED,
          reason: `Scope "${scopeId}" reached maxTokens (${l.limits.maxTokens}).`,
        };
      }
      if (l.limits.maxCostUsd !== undefined && l.usedCostUsd >= l.limits.maxCostUsd) {
        return {
          decision: 'deny',
          code: HALT_BUDGET_COST_EXCEEDED,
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
      if (isVelocityExceeded(l, ctx.nowMs())) {
        return {
          decision: 'deny',
          code: HALT_BUDGET_VELOCITY_EXCEEDED,
          reason: `Scope "${scopeId}" reached rolling spend velocity limit ($${l.limits.maxSpendPerWindowUsd}).`,
        };
      }

      if ((ctx.mode ?? 'live') !== 'live') {
        return { decision: 'abstain' };
      }

      const nowMs = ctx.nowMs();
      const swept = sweepAttempts(l, nowMs);

      // A model the driver knows no price for is recorded at $0, so maxCostUsd would never stop
      // it. The step is refused rather than left under a cap that cannot trip; configuring the
      // model's price on the driver binding lets it run.
      if (!input?.skipReservation && swept.limits.maxCostUsd !== undefined && input?.modelUnpriced === true) {
        return {
          decision: 'deny',
          code: HALT_BUDGET_COST_UNPRICED,
          reason: `Scope "${scopeId}" caps cost at maxCostUsd ${swept.limits.maxCostUsd}, but no price is known for the step's model; configure one on the model driver's binding.`,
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
        const h = held(rt, swept, nowMs, ctx.runId);
        const cap = outputCap(rt, swept, inputTokens, prices, h.tokens, h.costUsd);
        if (cap !== undefined && cap.tokens < 1) {
          // Other runs' active reservations are what is missing only if the call fits beside used + uncertain.
          const withoutActive = outputCap(rt, swept, inputTokens, prices, h.uncertainTokens, h.uncertainCostUsd)!;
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
                code: HALT_BUDGET_COST_EXCEEDED,
                reason: `Scope "${scopeId}" has too little of maxCostUsd (${swept.limits.maxCostUsd}) left for the step's model call to read its estimated ${inputTokens} input tokens and write one.`,
              }
            : {
                decision: 'deny',
                code: HALT_BUDGET_TOKENS_EXCEEDED,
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

      const ledgerDoc = await ledgerFor(rt, store, scopeId);
      if (!ledgerDoc) return { decision: 'abstain' };
      const l = ledgerDoc.data;
      if (!hasAnyLimit(l.limits)) return { decision: 'abstain' };

      if (l.limits.maxActions !== undefined && l.usedActions >= l.limits.maxActions) {
        return {
          decision: 'deny',
          code: HALT_BUDGET_ACTIONS_EXCEEDED,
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
      if (isVelocityExceeded(l, ctx.nowMs())) {
        return {
          decision: 'deny',
          code: HALT_BUDGET_VELOCITY_EXCEEDED,
          reason: `Scope "${scopeId}" reached rolling spend velocity limit ($${l.limits.maxSpendPerWindowUsd}).`,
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
      const ledgerDoc = await ledgerFor(rt, store, scopeId);
      if (!ledgerDoc) return { decision: 'allow' };
      const l = ledgerDoc.data;
      if (isDurationExceeded(l, ctx.nowMs())) {
        return {
          decision: 'deny',
          code: HALT_BUDGET_DURATION_EXCEEDED,
          reason: `Parent scope "${scopeId}" wall-clock duration budget exhausted; sub-task admission blocked.`,
        };
      }
      if (isVelocityExceeded(l, ctx.nowMs())) {
        return {
          decision: 'deny',
          code: HALT_BUDGET_VELOCITY_EXCEEDED,
          reason: `Parent scope "${scopeId}" rolling spend velocity limit exceeded; sub-task admission blocked.`,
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
          code: CODE_BUDGET_EXCEEDED,
          reason: `Parent scope "${scopeId}" budget exhausted; sub-task admission blocked.`,
        };
      }
      return { decision: 'allow' };
    },
  };
}
