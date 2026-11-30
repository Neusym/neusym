import { budgetScopeFor } from '@neusym/contract-budget';
import { EVENT_MODEL_CALLED, type ModelCalledPayload } from '@neusym/contract-executor';
import { EVENT_TASK_CHANGED, isTerminalTaskStatus, type TaskChangedPayload } from '@neusym/contract-tasks';
import type { KitInstance } from '@neusym/sdk';
import { KILL_SWITCH_DOC_ID } from './constants.js';
import { chargeUsage, releaseReservation, usageDedupeKey } from './ledger.js';
import type { BudgetRuntime } from './types.js';

export function createBudgetEvents(rt: BudgetRuntime): NonNullable<KitInstance['events']> {
  return {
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
      await chargeUsage(rt, ctx, scopeId, p, dedupeKey);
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
      await releaseReservation(rt, ctx, scopeId, p.runId);
    },
  };
}
