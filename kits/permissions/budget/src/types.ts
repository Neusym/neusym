import type { BudgetLimits } from '@nsym/contract-budget';
import type { HarnessStepInput } from '@nsym/contract-executor';
import type { RuntimeHandles } from '@nsym/sdk';

export type ModelPrices = NonNullable<HarnessStepInput['modelPrices']>;

export interface KillSwitchDoc {
  scopeId: string;
  enabled: boolean;
  reason?: string;
}

export interface BudgetRuntime {
  readonly handles: RuntimeHandles;
  readonly killSwitchDefault: boolean;
  readonly reservationTtlMs: number;
  readonly attemptReservationTtlMs: number;
  readonly maxTokensPerCall: number;
  readonly warningThresholdRatio: number;
  readonly defaultLimits: BudgetLimits | undefined;
  readonly trackUnbudgetedScopes: boolean;
}
