import { CODE_RESOURCE_LOCK_CONFLICT } from '@neusym/contract-blackboard';
import {
  HALT_BUDGET_COST_EXCEEDED,
  HALT_BUDGET_DURATION_EXCEEDED,
  HALT_BUDGET_STEPS_EXCEEDED,
  HALT_BUDGET_TOKENS_EXCEEDED,
  HALT_KILL_SWITCH_ACTIVE,
} from '@neusym/contract-budget';
import { HALT_LEASE_LOST } from '@neusym/contract-executor';
import type { CliRun } from './cli-run.js';
import type { WatchdogAbortReason } from './types.js';

/** The watchdog of one CLI run: the signal that aborts the run, the periodic check, and its stop. */
export interface CliWatchdog {
  /** Aborted when a check stops the run; the reason is then on `cliRun.watchdogAbort`. */
  readonly signal: AbortSignal;
  /** One check; the run calls it every `watchdogIntervalMs`. */
  readonly check: () => Promise<void>;
  /**
   * A check that starts now, after one under way has ended, for a decision that needs what was
   * recorded just before it. Whether it stopped the run (or an earlier one did).
   */
  readonly checkNow: () => Promise<boolean>;
  /** Called once the harness run has settled: no later check may record an abort. */
  readonly stop: () => void;
}

/**
 * Watches a running CLI: stops it when the kill switch is turned on, the budget scope runs out of
 * tokens, cost, steps or time, the run's claim is taken over, or its blackboard lease cannot be
 * renewed; renews the lease once less than half its TTL is left.
 */
export const createWatchdog = (
  cliRun: CliRun,
  budgetScopeId: string,
  effectiveLeaseTtlMs: number | undefined,
  isClaimStillOurs: () => Promise<boolean>
): CliWatchdog => {
  const { ctx, run, budget, blackboard } = cliRun;
  const abortController = new AbortController();
  let running: Promise<void> | undefined;
  // Set once the harness run has settled. A check that was still awaiting a port read then must
  // not record an abort: it would halt a run that already finished (e.g. one that completed ok).
  let watchdogStopped = false;

  const triggerAbort = (reason: WatchdogAbortReason): void => {
    if (watchdogStopped || cliRun.watchdogAbort !== undefined) return;
    cliRun.watchdogAbort = reason;
    abortController.abort(reason.code);
  };

  const runWatchdogCheck = async (): Promise<void> => {
    if (watchdogStopped || cliRun.watchdogAbort !== undefined || abortController.signal.aborted) return;
    try {
      if (budget) {
        const killed = await budget.isKillSwitchEnabled(ctx);
        if (killed) {
          triggerAbort({
            kind: 'kill_switch',
            code: HALT_KILL_SWITCH_ACTIVE,
            reason: 'Kill switch activated while CLI run was in progress.',
          });
          return;
        }
        const ledger = await budget.getScopeBudget(ctx, budgetScopeId);
        if (ledger) {
          if (ledger.limits.maxTokens !== undefined && ledger.usedTokens >= ledger.limits.maxTokens) {
            triggerAbort({
              kind: 'budget',
              code: HALT_BUDGET_TOKENS_EXCEEDED,
              reason: `Token budget exhausted on scope "${budgetScopeId}" (${ledger.usedTokens}/${ledger.limits.maxTokens}).`,
            });
            return;
          }
          if (ledger.limits.maxCostUsd !== undefined && ledger.usedCostUsd >= ledger.limits.maxCostUsd) {
            triggerAbort({
              kind: 'budget',
              code: HALT_BUDGET_COST_EXCEEDED,
              reason: `Cost budget exhausted on scope "${budgetScopeId}" ($${ledger.usedCostUsd}/$${ledger.limits.maxCostUsd}).`,
            });
            return;
          }
          if (ledger.limits.maxSteps !== undefined && ledger.usedSteps > ledger.limits.maxSteps) {
            triggerAbort({
              kind: 'budget',
              code: HALT_BUDGET_STEPS_EXCEEDED,
              reason: `Step budget exceeded on scope "${budgetScopeId}" (${ledger.usedSteps}/${ledger.limits.maxSteps}).`,
            });
            return;
          }
          if (
            ledger.limits.maxDurationMs !== undefined &&
            ledger.firstActivityAtMs !== undefined &&
            ctx.nowMs() - ledger.firstActivityAtMs >= ledger.limits.maxDurationMs
          ) {
            triggerAbort({
              kind: 'budget',
              code: HALT_BUDGET_DURATION_EXCEEDED,
              reason: `Wall-clock duration budget exhausted on scope "${budgetScopeId}" (${ctx.nowMs() - ledger.firstActivityAtMs}ms >= ${ledger.limits.maxDurationMs}ms).`,
            });
            return;
          }
        }
      }
      if (!(await isClaimStillOurs())) {
        triggerAbort({
          kind: 'lease_lost',
          code: HALT_LEASE_LOST,
          reason: `Run "${run.id}" claim epoch ${run.claimEpoch} was superseded during CLI execution.`,
        });
        return;
      }
      if (cliRun.heldLease !== undefined && blackboard !== undefined && effectiveLeaseTtlMs !== undefined) {
        const remainingMs = cliRun.heldLease.expiresAtMs - ctx.nowMs();
        if (remainingMs < effectiveLeaseTtlMs / 2) {
          const renewed = await blackboard.renewLease(ctx, cliRun.heldLease.id, effectiveLeaseTtlMs);
          if (!renewed) {
            triggerAbort({
              kind: 'blackboard_lease',
              code: CODE_RESOURCE_LOCK_CONFLICT,
              reason: `Blackboard lease "${cliRun.heldLease.id}" on scope "${cliRun.heldLease.resourceScope}" expired or was lost during CLI execution.`,
            });
            return;
          }
          cliRun.heldLease = renewed;
        }
      }
    } catch {
      // Transient poll failure; next tick re-checks.
    }
  };

  // One check at a time: a tick that comes while one is under way is that one.
  const check = (): Promise<void> => {
    running ??= runWatchdogCheck().finally(() => {
      running = undefined;
    });
    return running;
  };

  return {
    signal: abortController.signal,
    check,
    checkNow: async () => {
      await running;
      await check();
      return cliRun.watchdogAbort !== undefined;
    },
    stop: () => {
      watchdogStopped = true;
    },
  };
};
