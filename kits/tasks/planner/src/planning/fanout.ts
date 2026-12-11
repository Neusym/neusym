import {
  CODE_STEP_REFERENCE_UNRESOLVED,
  MAX_FOREACH_ITEMS,
  PLAN_STEP_FAILED,
  type PlanRecord,
  type PlanStep,
} from '@neusym/contract-planner';
import { readOwnDottedPath, type RuntimeContext } from '@neusym/sdk';
import { mutatePlan } from '../store.js';
import type { PlannerRuntime } from '../types.js';
import { activeIdsOf, effectiveDependencies } from './dag.js';

/**
 * Dynamically expands ready `forEach` template steps into concrete parallel shard steps
 * (`<stepId>__item_0 .. <stepId>__item_<k-1>`) bounded by `MAX_FOREACH_ITEMS` (32), rewiring
 * downstream dependencies to wait for every expanded shard.
 */
export async function expandReadyForEachSteps(
  rt: PlannerRuntime,
  ctx: RuntimeContext,
  plan: PlanRecord
): Promise<PlanRecord> {
  const { tasks } = rt;
  if (plan.goalKind !== 'finite' || plan.status !== 'active' || plan.stale) return plan;
  let current = plan;

  for (;;) {
    const isGraph = current.steps.some((s) => s.dependsOn !== undefined);
    const completedIds = new Set(current.steps.filter((s) => s.status === 'completed').map((s) => s.id));
    let targetIdx = -1;
    for (let i = 0; i < current.steps.length; i++) {
      const st = current.steps[i]!;
      if (st.status !== 'pending' || st.forEach === undefined) continue;
      const deps = effectiveDependencies(current.steps, i, isGraph);
      if (deps.every((d) => completedIds.has(d))) {
        targetIdx = i;
        break;
      }
    }
    if (targetIdx < 0) return current;

    const templateStep = current.steps[targetIdx]!;
    const spec = templateStep.forEach!;
    const srcStep = current.steps.find((s) => s.id === spec.$fromStep);
    const srcTask = srcStep?.taskId !== undefined ? await tasks.getTask(ctx, srcStep.taskId) : undefined;
    const resolved = readOwnDottedPath(srcTask?.structuredOutput, spec.path);

    if (!resolved.found || !Array.isArray(resolved.value)) {
      const now = ctx.nowIso();
      const failedPlan = await mutatePlan(rt, ctx, current.id, (curr) => {
        if (curr.status !== 'active' || curr.stale) return undefined;
        const idx = curr.steps.findIndex((s) => s.id === templateStep.id && s.status === 'pending' && s.forEach !== undefined);
        if (idx < 0) return undefined;
        const nextSteps = curr.steps.map((s, i): PlanStep => {
          if (i !== idx) return s;
          const { forEach: _fe, ...rest } = s;
          return { ...rest, status: 'failed', failureCode: CODE_STEP_REFERENCE_UNRESOLVED };
        });
        const remainingActive = activeIdsOf(curr);
        const pause = !curr.continueOnStepFailure && remainingActive.length === 0;
        return {
          ...curr,
          steps: nextSteps,
          ...(pause ? { status: 'paused' as const, haltCode: PLAN_STEP_FAILED } : {}),
          updatedAt: now,
        };
      });
      return failedPlan ?? current;
    }

    const cap = Math.min(MAX_FOREACH_ITEMS, spec.maxItems ?? MAX_FOREACH_ITEMS);
    const items = (resolved.value as readonly unknown[]).slice(0, cap);
    const itemVar = spec.itemVar ?? 'item';
    const now = ctx.nowIso();

    const expanded = await mutatePlan(rt, ctx, current.id, (curr) => {
      if (curr.status !== 'active' || curr.stale) return undefined;
      const currIsGraph = curr.steps.some((s) => s.dependsOn !== undefined);
      const idx = curr.steps.findIndex((s) => s.id === templateStep.id && s.status === 'pending' && s.forEach !== undefined);
      if (idx < 0) return undefined;

      // Materialize explicit dependsOn on every step before replacing the template step with shards
      const explicitSteps: PlanStep[] = curr.steps.map((s, i) => ({
        ...s,
        dependsOn: [...effectiveDependencies(curr.steps, i, currIsGraph)],
      }));
      const target = explicitSteps[idx]!;
      const { forEach: _fe, ...baseStep } = target;

      if (items.length === 0) {
        const nextSteps = explicitSteps.map((s, i): PlanStep =>
          i === idx
            ? { ...baseStep, status: 'completed', completedAt: now, frozen: true }
            : s
        );
        const remainingActive = activeIdsOf(curr);
        const allSettled = nextSteps.every((s) => s.status === 'completed' || s.status === 'skipped');
        return {
          ...curr,
          steps: nextSteps,
          ...(allSettled && remainingActive.length === 0 ? { status: 'completed' as const } : {}),
          updatedAt: now,
        };
      }

      const shards: PlanStep[] = items.map((rawItem, shardIdx) => {
        const shardId = `${target.id}__item_${shardIdx}`;
        const clonedItem = JSON.parse(JSON.stringify(rawItem ?? null)) as unknown;
        const { procedureInput: baseInput, ...rest } = baseStep;
        const shardInput: Record<string, unknown> | undefined = spec.contextOnly
          ? baseInput
          : { ...(baseInput ?? {}), [itemVar]: clonedItem, [`${itemVar}Index`]: shardIdx };
        return {
          ...rest,
          id: shardId,
          title: `${baseStep.title} [${shardIdx + 1}/${items.length}]`,
          // The element is an upstream task's output: it travels as untrusted context, not in the prompt.
          prompt: `${baseStep.prompt}\n\n[${itemVar} #${shardIdx}] is in the attached plan.step_context item.`,
          ...(shardInput !== undefined ? { procedureInput: shardInput } : {}),
          expandedFromStepId: target.id,
          forEachItem: {
            fromStep: spec.$fromStep,
            path: spec.path,
            itemVar,
            index: shardIdx,
            ...(spec.contextOnly ? { value: clonedItem } : {}),
          },
          status: 'pending',
        };
      });
      const shardIds = shards.map((sh) => sh.id);

      const nextSteps: PlanStep[] = [];
      for (let i = 0; i < explicitSteps.length; i++) {
        if (i === idx) {
          nextSteps.push(...shards);
          continue;
        }
        const st = explicitSteps[i]!;
        const deps = st.dependsOn ?? [];
        if (deps.includes(target.id)) {
          const rewired = deps.flatMap((d) => (d === target.id ? shardIds : [d]));
          nextSteps.push({ ...st, dependsOn: [...new Set(rewired)] });
        } else {
          nextSteps.push(st);
        }
      }

      return {
        ...curr,
        steps: nextSteps,
        updatedAt: now,
      };
    });

    if (!expanded) return current;
    current = expanded;
    if (current.status !== 'active') return current;
  }
}
