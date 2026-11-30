import { executeCommand, openWorkspace } from '@neusym/cli';
import type { LogLine } from './state.js';

/**
 * Splits what `neusym run` prints into the environment's answer and the run's trace (the task
 * line and its span tree), as conversation lines.
 */
export function runOutputLines(stdout: string, exitCode: number): LogLine[] {
  const lines = stdout.replace(/\r/g, '').split('\n');
  const at = lines.findIndex((l) => l.trim() === 'answer:');
  const traceAt = lines.findIndex((l) => l.startsWith('task.run ') || l.startsWith('trace '));
  const out: LogLine[] = [];
  if (at >= 0) {
    const end = traceAt > at ? traceAt : lines.length;
    const answer = lines
      .slice(at + 1, end)
      .map((l) => l.replace(/^ {2}/, ''))
      .join('\n')
      .trim();
    if (answer.length > 0) out.push({ who: 'env', text: answer });
  }
  const trace = (traceAt >= 0 ? lines.slice(traceAt) : at < 0 ? lines : []).filter((l) => l.trim().length > 0 && !l.startsWith('trace '));
  for (const l of trace) out.push({ who: 'trace', text: l });
  if (out.length === 0) out.push({ who: exitCode === 0 ? 'env' : 'error', text: stdout.trim() || '(no output)' });
  return out;
}

/**
 * Runs one question in the environment being built, the way `neusym run <dir> <prompt>` does: it
 * boots the folder with its own profile, model binding and pack, runs the task, and closes it.
 */
export async function tryInEnvironment(dir: string, prompt: string, fallbackRoot?: string): Promise<LogLine[]> {
  const session = await openWorkspace(dir, { ...(fallbackRoot !== undefined ? { fallbackRoot } : {}) });
  try {
    const res = await executeCommand(session, 'run', [prompt]);
    return runOutputLines(res.stdout, res.exitCode);
  } finally {
    await session.close();
  }
}
