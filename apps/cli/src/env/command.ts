// `neusym env plan|lock|up|down|status <file>`: several workspaces as one environment.

import { loadEnvironment } from './environment.js';
import { planEnvironment, type EnvironmentPlan } from './plan.js';
import { environmentDown, environmentStatus, environmentUp, logPath } from './processes.js';

export const ENV_USAGE = 'Usage: neusym env plan|lock|up|down|status <environment-file> [--write] [--json]';

const formatUptime = (ms: number): string => {
  const s = Math.floor(ms / 1000);
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m${s % 60}s` : `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60)}m`;
};

const renderPlan = (plan: EnvironmentPlan): string =>
  [
    `environment ${plan.name}: ${plan.members.length} member(s) · ${plan.ok ? 'ok' : `${plan.findings.length} problem(s)`}`,
    ...plan.members.map((m) => `  ${m.id}  ${m.run}${m.level !== undefined ? `  level=${m.level}  kits=${m.kits}` : ''}${m.roles.length > 0 ? `  roles=${m.roles.join(',')}` : ''}`),
    ...plan.findings.map((f) => `  [${f.check}] ${f.message}`),
  ].join('\n');

/**
 * Runs an `env` subcommand. `runLock` locks one workspace (the `lock` command). No output holds an env
 * file's contents, a credential or a connection string.
 */
export async function runEnvCommand(
  argv: readonly string[],
  fallbackRoot: string | undefined,
  hostEnv: Readonly<Record<string, string | undefined>>,
  runLock: (workspaceDir: string, write: boolean) => Promise<string>
): Promise<{ exitCode: number; stdout: string }> {
  const [sub, ...rest] = argv;
  const json = rest.includes('--json');
  const write = rest.includes('--write');
  const positional = rest.filter((a) => !a.startsWith('--'));
  if (positional.length !== 1 || !['plan', 'lock', 'up', 'down', 'status'].includes(sub ?? '')) throw new Error(ENV_USAGE);
  const environment = loadEnvironment(positional[0]!);
  const out = (value: unknown, text: string, exitCode = 0) => ({ exitCode, stdout: json ? JSON.stringify(value, null, 2) : text });

  if (sub === 'plan') {
    const plan = await planEnvironment(environment, fallbackRoot, hostEnv);
    return out(plan, renderPlan(plan), plan.ok ? 0 : 1);
  }
  if (sub === 'lock') {
    const locked: { id: string; workspaceDir: string }[] = [];
    for (const member of environment.members) {
      await runLock(member.workspaceDir, write);
      locked.push({ id: member.id, workspaceDir: member.workspaceDir });
    }
    return out(
      { locked, written: write },
      [`environment ${environment.name}: ${locked.length} member(s) locked${write ? ' (neusym.lock.json written in each)' : ' (pass --write to write neusym.lock.json in each)'}`, ...locked.map((l) => `  ${l.id}  ${l.workspaceDir}`)].join('\n')
    );
  }
  if (sub === 'up') {
    // A set that does not make one environment is not started.
    const plan = await planEnvironment(environment, fallbackRoot, hostEnv);
    if (!plan.ok) throw new Error(`The environment does not plan, so nothing was started:\n${renderPlan(plan)}`);
    const started = await environmentUp(environment, fallbackRoot, hostEnv);
    return out(
      { started },
      started.length === 0
        ? `environment ${environment.name}: every member already runs.`
        : [`environment ${environment.name}: started ${started.join(', ')}`, ...started.map((id) => `  log: ${logPath(environment, id)}`)].join('\n')
    );
  }
  if (sub === 'down') {
    const stopped = await environmentDown(environment);
    return out({ stopped }, stopped.length === 0 ? `environment ${environment.name}: nothing was running.` : `environment ${environment.name}: stopped ${stopped.join(', ')}`);
  }
  const status = await environmentStatus(environment);
  return out(
    status,
    [
      `environment ${environment.name}: ${status.filter((s) => s.running).length}/${status.length} running`,
      ...status.map(
        (s) =>
          `  ${s.id}  ${s.run}  ${s.running ? `running  pid=${s.pid}  up ${formatUptime(s.upForMs ?? 0)}` : 'stopped'}${s.answers !== undefined ? `  ${s.answers ? 'answers' : 'does not answer'}` : ''}`
      ),
    ].join('\n')
  );
}
