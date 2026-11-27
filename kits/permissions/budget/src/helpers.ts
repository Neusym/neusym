import type { BudgetLedger, BudgetLimits } from '@nsym/contract-budget';
import type { HarnessStepInput } from '@nsym/contract-executor';
import { stableHash } from '@nsym/sdk';
import type { ModelPrices } from './types.js';

/** The step's estimated input tokens as a whole non-negative count (0 when absent or invalid). */
export function estimatedInputOf(input: HarnessStepInput | undefined): number {
  const n = input?.estimatedInputTokens;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.ceil(n) : 0;
}

/** The step's model prices, or `undefined` when absent or not finite non-negative numbers. */
export function modelPricesOf(input: HarnessStepInput | undefined): ModelPrices | undefined {
  const p = input?.modelPrices;
  const valid = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  return p !== undefined && valid(p.inputUsdPerToken) && valid(p.outputUsdPerToken) ? p : undefined;
}

export async function casRetryDelay(attempt: number, seed: string): Promise<void> {
  const capMs = Math.min(150, 25 * Math.pow(1.5, Math.min(Math.max(0, attempt - 1), 6)));
  const bucket = parseInt(stableHash([seed, attempt]).slice(0, 8), 16) / 0x1_0000_0000;
  const delayMs = 2 + Math.floor(bucket * Math.max(1, capMs - 1));
  await new Promise<void>((resolve) => {
    setTimeout(resolve, delayMs);
  });
}

export function hasAnyLimit(limits: BudgetLimits): boolean {
  return (
    limits.maxSteps !== undefined ||
    limits.maxActions !== undefined ||
    limits.maxTokens !== undefined ||
    limits.maxCostUsd !== undefined ||
    limits.maxDurationMs !== undefined
  );
}

export function isDurationExceeded(l: BudgetLedger, nowMs: number): boolean {
  return (
    l.limits.maxDurationMs !== undefined &&
    l.firstActivityAtMs !== undefined &&
    nowMs - l.firstActivityAtMs >= l.limits.maxDurationMs
  );
}
