import { EXECUTOR_POINTS, type ContextBuildInput } from '@nsym/contract-executor';
import { RUNNER_CONTRACT, RUNNER_PORT, type RunnerEngine } from '@nsym/contract-runner';
import { SECRETS_CONTRACT, SECRETS_PORT, type SecretsPort } from '@nsym/contract-secrets';
import { TOOLS_CONTRACT, TOOLS_PORT, type ToolsPort } from '@nsym/contract-tools';
import type { ContextItem, KitDefinition, KitEnginePort, KitManifest, RuntimeContext } from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };
import { matchesSkillTriggers, parseSkillMarkdown, validateSkillPackage } from './skill-md.js';

export { matchesSkillTriggers, parseSkillMarkdown, validateSkillPackage };

export const SKILLS_KIT: KitManifest = kitJson as KitManifest;

export interface SkillScriptSpec {
  readonly command: string;
  readonly args?: readonly string[];
  readonly files?: Readonly<Record<string, string>>;
}

export interface SkillPackageConfig {
  readonly id: string;
  readonly workKind: string;
  readonly title: string;
  readonly instructions: string;
  readonly triggers?: readonly string[];
  readonly script?: SkillScriptSpec;
}

export const skillsKit: KitDefinition = {
  manifest: SKILLS_KIT,
  contracts: {
    ports: [RUNNER_CONTRACT, SECRETS_CONTRACT, TOOLS_CONTRACT],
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
    const runner = handles.getPort<KitEnginePort<RunnerEngine>>(RUNNER_PORT);

    // Fail closed: skill scripts require an isolated runner unless explicitly allowed
    const hasScripts = packages.some((p) => p.script !== undefined);
    if (hasScripts && !runner && !allowScriptsWithoutRunner) {
      throw new Error(
        'Skill packages with scripts require runner@1 to be bound (or set allowScriptsWithoutRunner: true).'
      );
    }

    return {
      collectors: {
        'skill-playbook': (ctx: RuntimeContext, input: ContextBuildInput): readonly ContextItem[] =>
          packages
            .filter((pkg) => matchesSkillTriggers(pkg, input?.query))
            .map((pkg) => ({
              id: `skill:${pkg.id}`,
              source: 'system',
              tenantId: ctx.tenantId,
              kind: 'skill_playbook',
              content: {
                id: pkg.id,
                workKind: pkg.workKind,
                title: pkg.title,
                instructions: pkg.instructions,
                ...(pkg.script !== undefined && runner !== undefined ? { toolName: `skill.${pkg.id}` } : {}),
              },
              tainted: false,
            })),
      },
      start() {
        const tools = handles.getPort<ToolsPort>(TOOLS_PORT);
        if (!tools || !runner) return;

        for (const pkg of packages) {
          if (!pkg.script) continue;
          const toolName = `skill.${pkg.id}`;
          if (tools.getTool(toolName)) continue;
          const script = pkg.script;
          tools.registerTool({
            name: toolName,
            description: `Run isolated skill "${pkg.title}" (${pkg.workKind}).`,
            effect: 'draft',
            inputSchema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                input: { type: 'string' },
              },
            },
            async execute(args, env) {
              const res = await runner.exec(env.ctx, {
                command: script.command,
                args: [...(script.args ?? [])],
                ...(script.files !== undefined ? { files: script.files } : {}),
                ...(typeof args.input === 'string' ? { env: { SKILL_INPUT: args.input } } : {}),
              });
              const secrets = handles.getPort<SecretsPort>(SECRETS_PORT);
              const stdout = secrets ? secrets.redactText(env.ctx, res.stdout) : res.stdout;
              const stderr = secrets ? secrets.redactText(env.ctx, res.stderr) : res.stderr;
              return {
                untrusted: true,
                data: { exitCode: res.exitCode, timedOut: res.timedOut, stdout, stderr },
              };
            },
          });
        }
      },
    };
  },
};

export function createSkillsKit(): KitDefinition {
  return skillsKit;
}

export default skillsKit;
