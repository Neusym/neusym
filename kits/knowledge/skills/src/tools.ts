import { REDACTOR_PORT, type RedactorPort } from '@neusym/contract-redactor';
import { TOOLS_PORT, type ToolRawResult, type ToolsPort } from '@neusym/contract-tools';
import type { RuntimeContext } from '@neusym/sdk';
import { SKILL_RUN_TOOL, SKILL_TOOL_PREFIX } from './constants.js';
import { effectiveSkill } from './resolve.js';
import type { SkillsRuntime } from './types.js';

/**
 * Runs the script of the version of skill `name` that `ctx` sees (shadow override, live trial
 * target, active stored version, else the config package), never a version it does not see.
 */
async function runSkillScript(
  rt: SkillsRuntime,
  ctx: RuntimeContext,
  name: string,
  input: unknown
): Promise<ToolRawResult> {
  const { handles, runner } = rt;
  if (!runner) throw new Error('Skill scripts require runner@1.');
  const skill = await effectiveSkill(rt, ctx, name);
  if (!skill) {
    throw Object.assign(new Error(`Skill "${name}" is not available.`), { code: 'SKILL_NOT_FOUND', retryable: false });
  }
  const script = skill.script;
  if (!script) {
    const which = skill.version !== undefined ? ` v${skill.version}` : '';
    throw Object.assign(new Error(`Skill "${name}"${which} has no script.`), {
      code: 'SKILL_HAS_NO_SCRIPT',
      retryable: false,
    });
  }
  const res = await runner.exec(ctx, {
    command: script.command,
    args: [...(script.args ?? [])],
    ...(script.files !== undefined ? { files: script.files } : {}),
    ...(typeof input === 'string' ? { env: { SKILL_INPUT: input } } : {}),
  });
  const secrets = handles.getPort<RedactorPort>(REDACTOR_PORT);
  const stdout = secrets ? secrets.redactText(ctx, res.stdout) : res.stdout;
  const stderr = secrets ? secrets.redactText(ctx, res.stderr) : res.stderr;
  return {
    untrusted: true,
    data: {
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      stdout,
      stderr,
      ...(skill.version !== undefined ? { version: skill.version } : {}),
    },
  };
}

/**
 * Registers, once at start (tools are platform-wide), `skill.<id>` for each config package with a
 * script and `skills.run` for every other skill, stored versions included. Both run the script of
 * the version the caller's context sees, so a tool name never runs another version's script.
 */
export function registerSkillTools(rt: SkillsRuntime): void {
  const { handles, packages, runner, ownedTools } = rt;
  const tools = handles.getPort<ToolsPort>(TOOLS_PORT);
  if (!tools || !runner) return;

  for (const pkg of packages) {
    if (!pkg.script) continue;
    const toolName = `${SKILL_TOOL_PREFIX}${pkg.id}`;
    if (tools.getTool(toolName)) continue;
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
      execute: (args, env) => runSkillScript(rt, env.ctx, pkg.id, args.input),
    });
    ownedTools.add(toolName);
  }

  if (!tools.getTool(SKILL_RUN_TOOL)) {
    tools.registerTool({
      name: SKILL_RUN_TOOL,
      description: 'Run the isolated script of the skill named by a playbook (its toolArgs.skill).',
      effect: 'draft',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['skill'],
        properties: {
          skill: { type: 'string' },
          input: { type: 'string' },
        },
      },
      execute: (args, env) => runSkillScript(rt, env.ctx, String(args.skill), args.input),
    });
    ownedTools.add(SKILL_RUN_TOOL);
  }
}
