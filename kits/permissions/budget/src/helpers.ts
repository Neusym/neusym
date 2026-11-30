import type { BudgetLedger, BudgetLimits, SpendVelocityBucket } from '@neusym/contract-budget';
import type { HarnessStepInput } from '@neusym/contract-executor';
import { stableHash } from '@neusym/sdk';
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
    limits.maxDurationMs !== undefined ||
    limits.maxSpendPerWindowUsd !== undefined
  );
}

export function isDurationExceeded(l: BudgetLedger, nowMs: number): boolean {
  return (
    l.limits.maxDurationMs !== undefined &&
    l.firstActivityAtMs !== undefined &&
    nowMs - l.firstActivityAtMs >= l.limits.maxDurationMs
  );
}

const DEFAULT_VELOCITY_WINDOW_MS = 60_000;
const VELOCITY_BUCKET_SLOTS = 10;

export function effectiveVelocityWindowMs(limits: BudgetLimits): number {
  return limits.velocityWindowMs !== undefined && limits.velocityWindowMs > 0
    ? limits.velocityWindowMs
    : DEFAULT_VELOCITY_WINDOW_MS;
}

export function recordVelocitySpend(
  buckets: readonly SpendVelocityBucket[] | undefined,
  limits: BudgetLimits,
  nowMs: number,
  addedCostUsd: number
): readonly SpendVelocityBucket[] | undefined {
  const windowMs = effectiveVelocityWindowMs(limits);
  const slotMs = Math.max(1, Math.floor(windowMs / VELOCITY_BUCKET_SLOTS));
  const cutoff = nowMs - windowMs;
  const active = (buckets ?? []).filter((b) => b.windowStartMs + slotMs > cutoff);
  if (addedCostUsd <= 0) {
    return active.length > 0 ? active : undefined;
  }
  const slotStart = Math.floor(nowMs / slotMs) * slotMs;
  const next = [...active];
  const existingIdx = next.findIndex((b) => b.windowStartMs === slotStart);
  if (existingIdx >= 0) {
    const prev = next[existingIdx]!;
    next[existingIdx] = {
      windowStartMs: slotStart,
      costUsd: Math.round((prev.costUsd + addedCostUsd) * 1e12) / 1e12,
    };
  } else {
    next.push({ windowStartMs: slotStart, costUsd: Math.round(addedCostUsd * 1e12) / 1e12 });
  }
  return next.length > 0 ? next : undefined;
}

export function windowSpentUsd(l: BudgetLedger, nowMs: number): number {
  if (!l.spendWindowBuckets || l.spendWindowBuckets.length === 0) return 0;
  const windowMs = effectiveVelocityWindowMs(l.limits);
  const slotMs = Math.max(1, Math.floor(windowMs / VELOCITY_BUCKET_SLOTS));
  const cutoff = nowMs - windowMs;
  let total = 0;
  for (const b of l.spendWindowBuckets) {
    if (b.windowStartMs + slotMs > cutoff) {
      total += b.costUsd;
    }
  }
  return total;
}

export function isVelocityExceeded(l: BudgetLedger, nowMs: number, extraCostUsd = 0): boolean {
  const cap = l.limits.maxSpendPerWindowUsd;
  if (cap === undefined) return false;
  const spent = windowSpentUsd(l, nowMs);
  return extraCostUsd > 0 ? spent + extraCostUsd > cap + 1e-12 : spent >= cap - 1e-12;
}
