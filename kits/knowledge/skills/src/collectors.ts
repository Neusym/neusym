import type { ContextBuildInput } from '@neusym/contract-executor';
import type { ContextItem, KitInstance, RuntimeContext } from '@neusym/sdk';
import { SKILL_RUN_TOOL, SKILL_TOOL_PREFIX } from './constants.js';
import { effectiveSkills } from './resolve.js';
import { matchesSkillTriggers } from './skill-md.js';
import type { SkillsRuntime } from './types.js';

export function createSkillsCollectors(rt: SkillsRuntime): NonNullable<KitInstance['collectors']> {
  const { ownedTools } = rt;
  // A playbook names only a tool this kit registered, and that tool runs the version shown here.
  const toolFor = (id: string): { toolName: string; toolArgs?: { skill: string } } | undefined => {
    const own = `${SKILL_TOOL_PREFIX}${id}`;
    if (ownedTools.has(own)) return { toolName: own };
    if (ownedTools.has(SKILL_RUN_TOOL)) return { toolName: SKILL_RUN_TOOL, toolArgs: { skill: id } };
    return undefined;
  };
  return {
    'skill-playbook': async (ctx: RuntimeContext, input: ContextBuildInput): Promise<readonly ContextItem[]> => {
      const merged = await effectiveSkills(rt, ctx);
      return [...merged.values()]
        .filter((pkg) => matchesSkillTriggers(pkg, input?.query))
        .map((pkg) => {
          const tool = pkg.script !== undefined ? toolFor(pkg.id) : undefined;
          return {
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
              ...(tool ?? {}),
            },
            tainted: false,
            meta: {
              artifactKind: 'skill',
              artifactId: pkg.version !== undefined ? `${pkg.id}@v${pkg.version}` : pkg.id,
              ...(pkg.version !== undefined ? { artifactVersion: pkg.version } : {}),
            },
          };
        });
    },
  };
}
