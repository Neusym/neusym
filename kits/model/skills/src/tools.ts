import { SECRETS_PORT, type SecretsPort } from '@nsym/contract-secrets';
import { TOOLS_PORT, type ToolsPort } from '@nsym/contract-tools';
import type { SkillsRuntime } from './types.js';

export function registerSkillTools(rt: SkillsRuntime): void {
  const { handles, packages, runner } = rt;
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
}
