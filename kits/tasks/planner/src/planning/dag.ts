import type { PlanRecord, PlanStep } from '@neusym/contract-planner';

export function activeIdsOf(plan: Pick<PlanRecord, 'activeTaskId' | 'activeTaskIds'>): readonly string[] {
  if (plan.activeTaskIds !== undefined) return plan.activeTaskIds;
  return plan.activeTaskId !== undefined ? [plan.activeTaskId] : [];
}

export function withActiveIds(plan: PlanRecord, ids: readonly string[]): PlanRecord {
  const { activeTaskId: _oldOne, activeTaskIds: _oldMany, ...rest } = plan;
  if (ids.length === 0) return rest;
  return {
    ...rest,
    activeTaskId: ids[0],
    activeTaskIds: [...ids],
  };
}

export function resetStepToPending(step: PlanStep, decrementAttempt = false): PlanStep {
  const { taskId: _t, completedAt: _c, skippedAt: _sk, frozen: _fr, failureCode: _f, attempt, ...rest } = step;
  const nextAttempt =
    decrementAttempt && attempt !== undefined ? (attempt > 1 ? attempt - 1 : undefined) : attempt;
  return {
    ...rest,
    ...(nextAttempt !== undefined ? { attempt: nextAttempt } : {}),
    status: 'pending',
  };
}

/** A `forEach` step whose array was empty: completed with no task and no shards. */
export const isEmptyFanOut = (step: PlanStep): boolean =>
  step.status === 'completed' && step.taskId === undefined && step.expandedFromStepId === undefined;

/**
 * The steps a failed step's retry resets: the failed step, each step its `retry.rerun` names, and
 * every step on a path between them. A `forEach` step that was expanded is no longer in the plan, so
 * a rerun naming it reruns its shards (all of them: the failure does not say which one is at fault),
 * and the steps between them and the failed step, such as the one that gathered their outputs. An
 * empty fan-out has nothing to rerun and stays completed (reset, it would run as a plain step).
 */
export function causalRerunSet(
  steps: readonly PlanStep[],
  failedStepId: string,
  explicitRerun: readonly string[]
): Set<string> {
  const result = new Set<string>([failedStepId]);
  if (explicitRerun.length === 0) return result;
  const ancestors = ancestorIds(steps);
  const failedAncestors = ancestors.get(failedStepId) ?? new Set<string>();
  const ids = new Set(steps.map((s) => s.id));
  const roots = explicitRerun.flatMap((id) => {
    if (ids.has(id)) return [id];
    const shards = steps.filter((s) => s.expandedFromStepId === id).map((s) => s.id);
    return shards.length > 0 ? shards : [id];
  });
  for (const rootId of roots) {
    result.add(rootId);
    // Every intermediate step B on any directed path rootId -> ... -> B -> ... -> failedStepId
    for (const candidateId of failedAncestors) {
      if (ancestors.get(candidateId)?.has(rootId)) {
        result.add(candidateId);
      }
    }
  }
  for (const s of steps) {
    if (s.id !== failedStepId && isEmptyFanOut(s)) result.delete(s.id);
  }
  return result;
}

/** The highest attempt number used per step id, over the current steps and every earlier revision. */
export function usedStepAttempts(plan: Pick<PlanRecord, 'steps' | 'stepAttempts'>): Record<string, number> {
  const used: Record<string, number> = { ...(plan.stepAttempts ?? {}) };
  for (const s of plan.steps) {
    if (s.attempt !== undefined && s.attempt > (used[s.id] ?? 0)) used[s.id] = s.attempt;
  }
  return used;
}

/** Every step's dependencies, direct and indirect, under the plan's dependency rule. */
export function ancestorIds(steps: readonly PlanStep[]): Map<string, Set<string>> {
  const isGraph = steps.some((s) => s.dependsOn !== undefined);
  const direct = new Map(steps.map((s, i) => [s.id, effectiveDependencies(steps, i, isGraph)]));
  const memo = new Map<string, Set<string>>();
  const visit = (id: string): Set<string> => {
    const known = memo.get(id);
    if (known) return known;
    const out = new Set<string>();
    memo.set(id, out);
    for (const dep of direct.get(id) ?? []) {
      out.add(dep);
      for (const a of visit(dep)) out.add(a);
    }
    return out;
  };
  for (const s of steps) visit(s.id);
  return memo;
}

/**
 * Dependency rule: if NO step of a plan declares `dependsOn`, the plan is a sequential chain
 * (each step depends on the previous step). If ANY step declares `dependsOn`, the plan is a DAG
 * and steps without `dependsOn` (or with `[]`) are roots.
 */
export function effectiveDependencies(steps: readonly PlanStep[], index: number, isGraph: boolean): readonly string[] {
  if (!isGraph) {
    return index === 0 ? [] : [steps[index - 1]!.id];
  }
  return steps[index]!.dependsOn ?? [];
}

export function readyStepIndices(steps: readonly PlanStep[]): number[] {
  const isGraph = steps.some((s) => s.dependsOn !== undefined);
  const completedIds = new Set(steps.filter((s) => s.status === 'completed').map((s) => s.id));
  const ready: number[] = [];
  for (let i = 0; i < steps.length; i++) {
    if (steps[i]!.status !== 'pending') continue;
    const deps = effectiveDependencies(steps, i, isGraph);
    if (deps.every((d) => completedIds.has(d))) {
      ready.push(i);
    }
  }
  return ready;
}
