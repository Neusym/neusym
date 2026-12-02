import { RELEASES_PORT, type ReleasesPort } from '@neusym/contract-releases';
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
 * The candidate versions `ctx` sees in place of their names' active ones: the per-trace override in
 * shadow mode, else the live task's `evalTrial` target of kind `skill` (a missing target fails
 * closed with `TRIAL_TARGET_NOT_FOUND`), else, for a live task, the skill versions in canary whose
 * current stage takes this task (`releases@1` `resolveCanaryTargetsForTask`, which records that
 * the task ran them).
 */
export async function candidateSkillsFor(rt: SkillsRuntime, ctx: RuntimeContext): Promise<SkillVersionRecord[]> {
  if ((ctx.mode ?? 'live') === 'shadow') {
    const overrideId = rt.shadowOverrides.get(shadowKey(ctx));
    const cand = overrideId !== undefined ? await getSkill(rt, ctx, overrideId) : undefined;
    return cand ? [cand] : [];
  }
  if (ctx.taskId === undefined) return [];
  const task = await rt.handles.getPort<TasksPort>(TASKS_PORT)?.getTask(ctx, ctx.taskId);
  if (task?.evalTrial !== undefined) {
    const trialTarget = task.evalTrial.target;
    if (trialTarget?.kind !== 'skill') return [];
    const cand = await getSkill(rt, ctx, trialTarget.id);
    if (!cand) {
      throw Object.assign(new Error(`Trial target skill "${trialTarget.id}" was not found.`), {
        code: CODE_TRIAL_TARGET_NOT_FOUND,
        retryable: false,
      });
    }
    return [cand];
  }
  if ((ctx.mode ?? 'live') !== 'live') return [];
  const releases = rt.handles.getPort<ReleasesPort>(RELEASES_PORT);
  const assigned = releases?.resolveCanaryTargetsForTask
    ? await releases.resolveCanaryTargetsForTask(ctx, ctx.taskId, 'skill')
    : [];
  const cands: SkillVersionRecord[] = [];
  for (const a of assigned) {
    const cand = await getSkill(rt, ctx, a.target.id);
    if (cand) cands.push(cand);
  }
  return cands;
}

/** Every skill `ctx` sees, by name: config packages, replaced by active versions, replaced by candidates. */
export async function effectiveSkills(rt: SkillsRuntime, ctx: RuntimeContext): Promise<Map<string, EffectiveSkill>> {
  const merged = new Map<string, EffectiveSkill>();
  for (const pkg of rt.packages) merged.set(pkg.id, pkg);
  for (const stored of await listActiveSkills(rt, ctx)) merged.set(stored.name, toEffectiveSkill(stored));
  for (const cand of await candidateSkillsFor(rt, ctx)) merged.set(cand.name, toEffectiveSkill(cand));
  return merged;
}

/** The version of skill `name` that `ctx` sees, by the same precedence as `effectiveSkills`. */
export async function effectiveSkill(
  rt: SkillsRuntime,
  ctx: RuntimeContext,
  name: string
): Promise<EffectiveSkill | undefined> {
  const cand = (await candidateSkillsFor(rt, ctx)).find((c) => c.name === name);
  if (cand) return toEffectiveSkill(cand);
  const pointer = await getActiveSkill(rt, ctx, name);
  const active = pointer ? await getSkill(rt, ctx, pointer.skillVersionId) : undefined;
  if (active) return toEffectiveSkill(active);
  return rt.packages.find((pkg) => pkg.id === name);
}
