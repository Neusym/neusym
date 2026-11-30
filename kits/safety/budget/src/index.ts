import { BUDGET_CONTRACT, BUDGET_EVENTS, BUDGET_PORT, type BudgetLimits } from '@neusym/contract-budget';
import { DELEGATION_POINTS } from '@neusym/contract-delegation';
import { EXECUTOR_EVENTS, EXECUTOR_POINTS } from '@neusym/contract-executor';
import { TASKS_CONTRACT, TASKS_EVENTS } from '@neusym/contract-tasks';
import { TOOLS_POINTS } from '@neusym/contract-tools';
import type { KitDefinition } from '@neusym/sdk';
import { BUDGET_KIT } from './constants.js';
import { createBudgetEvents } from './events.js';
import { createBudgetGuards } from './guards.js';
import { createBudgetPort } from './port.js';
import type { BudgetRuntime } from './types.js';

export { BUDGET_KIT } from './constants.js';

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

    const rt: BudgetRuntime = {
      handles,
      killSwitchDefault,
      reservationTtlMs,
      attemptReservationTtlMs,
      maxTokensPerCall,
      warningThresholdRatio,
      defaultLimits,
      trackUnbudgetedScopes,
    };
    const budgetPort = createBudgetPort(rt);

    return {
      ports: { [BUDGET_PORT]: budgetPort },
      guards: createBudgetGuards(rt),
      events: createBudgetEvents(rt),
    };
  },
};

export function createBudgetKit(): KitDefinition {
  return budgetKit;
}

export default budgetKit;
