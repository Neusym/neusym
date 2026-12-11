import type { PlanRecord } from '@neusym/contract-planner';
import { StoreError } from '@neusym/sdk';

export function codedError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

export function isCasConflict(err: unknown): boolean {
  if (err instanceof StoreError && err.code === 'CAS_CONFLICT') return true;
  return (err as { code?: unknown } | null)?.code === 'CAS_CONFLICT';
}

export function effectiveSubtaskWindowMs(
  plan: PlanRecord,
  runtimeWindowMs: number | undefined
): number | undefined {
  if (plan.goalKind !== 'continuous') return undefined;
  const w = plan.subtaskWindowMs ?? runtimeWindowMs;
  return typeof w === 'number' && Number.isFinite(w) && w >= 1_000 ? Math.floor(w) : undefined;
}

export function activeWindowTimestamps(plan: PlanRecord, nowMs: number, windowMs: number): number[] {
  const cutoff = nowMs - windowMs;
  return (plan.subtaskWindowTimestampsMs ?? []).filter((ts) => ts > cutoff);
}

export function isSubtaskAllowanceExhausted(
  plan: PlanRecord,
  nowMs: number,
  maxSubtasksPerGoal: number,
  runtimeWindowMs: number | undefined
): boolean {
  const windowMs = effectiveSubtaskWindowMs(plan, runtimeWindowMs);
  if (windowMs === undefined) return plan.subtasksCreated >= maxSubtasksPerGoal;
  return activeWindowTimestamps(plan, nowMs, windowMs).length >= maxSubtasksPerGoal;
}
