import type { ContextBuildInput } from '@nsym/contract-executor';
import type { SkillPackageConfig } from '@nsym/contract-skills';
import { CODE_TRIAL_TARGET_NOT_FOUND, TASKS_PORT, type TasksPort } from '@nsym/contract-tasks';
import type { ContextItem, KitInstance, RuntimeContext } from '@nsym/sdk';
import { shadowKey } from './helpers.js';
import { matchesSkillTriggers } from './skill-md.js';
import { getSkill, listActiveSkills } from './store.js';
import type { SkillsRuntime } from './types.js';

export function createSkillsCollectors(rt: SkillsRuntime): NonNullable<KitInstance['collectors']> {
  const { handles, packages, runner, shadowOverrides } = rt;
  return {
    'skill-playbook': async (ctx: RuntimeContext, input: ContextBuildInput): Promise<readonly ContextItem[]> => {
      const merged = new Map<string, SkillPackageConfig & { readonly version?: number }>();
      for (const pkg of packages) {
        merged.set(pkg.id, pkg);
      }
      for (const stored of await listActiveSkills(rt, ctx)) {
        merged.set(stored.name, {
          id: stored.name,
          workKind: stored.workKind,
          title: stored.title,
          instructions: stored.instructions,
          ...(stored.triggers !== undefined ? { triggers: stored.triggers } : {}),
          ...(stored.script !== undefined ? { script: stored.script } : {}),
          version: stored.version,
        });
      }
      if ((ctx.mode ?? 'live') === 'shadow') {
        const overrideId = shadowOverrides.get(shadowKey(ctx));
        if (overrideId !== undefined) {
          const cand = await getSkill(rt, ctx, overrideId);
          if (cand) {
            merged.set(cand.name, {
              id: cand.name,
              workKind: cand.workKind,
              title: cand.title,
              instructions: cand.instructions,
              ...(cand.triggers !== undefined ? { triggers: cand.triggers } : {}),
              ...(cand.script !== undefined ? { script: cand.script } : {}),
              version: cand.version,
            });
          }
        }
      } else if (ctx.taskId !== undefined) {
        const tasks = handles.getPort<TasksPort>(TASKS_PORT);
        if (tasks) {
          const task = await tasks.getTask(ctx, ctx.taskId);
          const trialTarget = task?.evalTrial?.target;
          if (trialTarget?.kind === 'skill') {
            const cand = await getSkill(rt, ctx, trialTarget.id);
            if (!cand) {
              throw Object.assign(
                new Error(`Trial target skill "${trialTarget.id}" was not found.`),
                { code: CODE_TRIAL_TARGET_NOT_FOUND, retryable: false }
              );
            }
            merged.set(cand.name, {
              id: cand.name,
              workKind: cand.workKind,
              title: cand.title,
              instructions: cand.instructions,
              ...(cand.triggers !== undefined ? { triggers: cand.triggers } : {}),
              ...(cand.script !== undefined ? { script: cand.script } : {}),
              version: cand.version,
            });
          }
        }
      }

      return [...merged.values()]
        .filter((pkg) => matchesSkillTriggers(pkg, input?.query))
        .map((pkg) => ({
          id: `skill:${pkg.id}`,
          source: 'system',
          tenantId: ctx.tenantId,
          kind: 'skill_playbook',
          content: {
            id: pkg.id,
            ...(pkg.version !== undefined ? { version: pkg.version } : {}),
            workKind: pkg.workKind,
            title: pkg.title,
            instructions: pkg.instructions,
            ...(pkg.script !== undefined && runner !== undefined ? { toolName: `skill.${pkg.id}` } : {}),
          },
          tainted: false,
        }));
    },
  };
}
