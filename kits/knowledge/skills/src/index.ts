import { EXECUTOR_POINTS } from '@neusym/contract-executor';
import { RELEASES_CONTRACT } from '@neusym/contract-releases';
import { RUNNER_CONTRACT, RUNNER_PORT, type RunnerDriver } from '@neusym/contract-runner';
import { SECRETS_CONTRACT } from '@neusym/contract-secrets';
import { SKILLS_CONTRACT, SKILLS_PORT, type SkillPackageConfig, type SkillScriptSpec } from '@neusym/contract-skills';
import { TASKS_CONTRACT } from '@neusym/contract-tasks';
import { TOOLS_CONTRACT } from '@neusym/contract-tools';
import type { KitDefinition, KitDriverPort } from '@neusym/sdk';
import { createSkillsCollectors } from './collectors.js';
import { SKILLS_KIT } from './constants.js';
import { createSkillsPort } from './port.js';
import { matchesSkillTriggers, parseSkillMarkdown, validateSkillPackage } from './skill-md.js';
import { registerSkillTools } from './tools.js';
import type { SkillsRuntime } from './types.js';

export { SKILLS_KIT } from './constants.js';

export { matchesSkillTriggers, parseSkillMarkdown, validateSkillPackage };
export type { SkillPackageConfig, SkillScriptSpec };

export const skillsKit: KitDefinition = {
  manifest: SKILLS_KIT,
  contracts: {
    ports: [SKILLS_CONTRACT, RELEASES_CONTRACT, RUNNER_CONTRACT, SECRETS_CONTRACT, TASKS_CONTRACT, TOOLS_CONTRACT],
    points: [...EXECUTOR_POINTS],
  },
  create(handles, config) {
    const allowScriptsWithoutRunner = config.allowScriptsWithoutRunner as boolean;
    const configuredPackages = (config.packages ?? []) as readonly SkillPackageConfig[];
    const markdownPackages = ((config.markdownPackages ?? []) as readonly string[]).map((md) =>
      parseSkillMarkdown(md)
    );
    const packages: readonly SkillPackageConfig[] = [...configuredPackages, ...markdownPackages];
    for (const pkg of packages) {
      const errors = validateSkillPackage(pkg);
      if (errors.length > 0) {
        throw new Error(errors.join(' '));
      }
    }
    const runner = handles.getPort<KitDriverPort<RunnerDriver>>(RUNNER_PORT);

    // Fail closed: skill scripts require an isolated runner unless explicitly allowed
    const hasScripts = packages.some((p) => p.script !== undefined);
    if (hasScripts && !runner && !allowScriptsWithoutRunner) {
      throw new Error(
        'Skill packages with scripts require runner@1 to be bound (or set allowScriptsWithoutRunner: true).'
      );
    }

    // Per-trace shadow evaluation overrides (consulted ONLY when ctx.mode === 'shadow').
    const shadowOverrides = new Map<string, string>();
    const ownedTools = new Set<string>();

    const rt: SkillsRuntime = {
      handles,
      allowScriptsWithoutRunner,
      packages,
      runner,
      shadowOverrides,
      ownedTools,
    };
    const port = createSkillsPort(rt);

    return {
      ports: { [SKILLS_PORT]: port },
      collectors: createSkillsCollectors(rt),
      start() {
        return registerSkillTools(rt);
      },
    };
  },
};

export function createSkillsKit(): KitDefinition {
  return skillsKit;
}

export default skillsKit;
