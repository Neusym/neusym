import type { SkillVersionRecord } from '@neusym/contract-skills';
import { CODE_TRIAL_TARGET_NOT_FOUND, TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import type { RuntimeContext } from '@neusym/sdk';
import { shadowKey } from './helpers.js';
import { getActiveSkill, getSkill, listActiveSkills } from './store.js';
import type { EffectiveSkill, SkillsRuntime } from './types.js';

export const toEffectiveSkill = (rec: SkillVersionRecord): EffectiveSkill => ({
  id: rec.name,
  workKind: rec.workKind,
  title: rec.title,
  instructions: rec.instructions,
  ...(rec.triggers !== undefined ? { triggers: rec.triggers } : {}),
  ...(rec.script !== undefined ? { script: rec.script } : {}),
  version: rec.version,
});

/**
 * The candidate version `ctx` sees in place of its name's active one: the per-trace override in
 * shadow mode, else the live task's `evalTrial` target of kind `skill` (a missing target fails
 * closed with `TRIAL_TARGET_NOT_FOUND`).
 */
export async function candidateSkillFor(rt: SkillsRuntime, ctx: RuntimeContext): Promise<SkillVersionRecord | undefined> {
  if ((ctx.mode ?? 'live') === 'shadow') {
    const overrideId = rt.shadowOverrides.get(shadowKey(ctx));
    return overrideId !== undefined ? getSkill(rt, ctx, overrideId) : undefined;
  }
  if (ctx.taskId === undefined) return undefined;
  const tasks = rt.handles.getPort<TasksPort>(TASKS_PORT);
  if (!tasks) return undefined;
  const task = await tasks.getTask(ctx, ctx.taskId);
  const trialTarget = task?.evalTrial?.target;
  if (trialTarget?.kind !== 'skill') return undefined;
  const cand = await getSkill(rt, ctx, trialTarget.id);
  if (!cand) {
    throw Object.assign(new Error(`Trial target skill "${trialTarget.id}" was not found.`), {
      code: CODE_TRIAL_TARGET_NOT_FOUND,
      retryable: false,
    });
  }
  return cand;
}

/** Every skill `ctx` sees, by name: config packages, replaced by active versions, replaced by the candidate. */
export async function effectiveSkills(rt: SkillsRuntime, ctx: RuntimeContext): Promise<Map<string, EffectiveSkill>> {
  const merged = new Map<string, EffectiveSkill>();
  for (const pkg of rt.packages) merged.set(pkg.id, pkg);
  for (const stored of await listActiveSkills(rt, ctx)) merged.set(stored.name, toEffectiveSkill(stored));
  const cand = await candidateSkillFor(rt, ctx);
  if (cand) merged.set(cand.name, toEffectiveSkill(cand));
  return merged;
}

/** The version of skill `name` that `ctx` sees, by the same precedence as `effectiveSkills`. */
export async function effectiveSkill(
  rt: SkillsRuntime,
  ctx: RuntimeContext,
  name: string
): Promise<EffectiveSkill | undefined> {
  const cand = await candidateSkillFor(rt, ctx);
  if (cand?.name === name) return toEffectiveSkill(cand);
  const pointer = await getActiveSkill(rt, ctx, name);
  const active = pointer ? await getSkill(rt, ctx, pointer.skillVersionId) : undefined;
  if (active) return toEffectiveSkill(active);
  return rt.packages.find((pkg) => pkg.id === name);
}
