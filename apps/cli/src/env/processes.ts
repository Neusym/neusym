// `neusym env up|down|status`: each member as its own process, with a pid file and a log in the
// environment's run folder. Restarting a member that dies is the OS service manager's job, not this.

import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { packageRoot } from '@neusym/loader';
import { memberEnv, type Environment, type EnvironmentMember } from './environment.js';

interface PidFile {
  readonly pid: number;
  readonly startedAt: string;
  readonly run: 'server' | 'worker';
  /** When the operating system says the process started (`processStart`), where that can be read. */
  readonly processStart?: string;
}

export interface MemberStatus {
  readonly id: string;
  readonly run: 'server' | 'worker';
  readonly running: boolean;
  readonly pid?: number;
  readonly startedAt?: string;
  readonly upForMs?: number;
  /** For the server: whether it answered `GET /livez`. */
  readonly answers?: boolean;
}

const pidPath = (env: Environment, id: string): string => join(env.runDir, `${id}.pid`);
export const logPath = (env: Environment, id: string): string => join(env.runDir, `${id}.log`);

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // Alive, but another user's: still running.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/**
 * When the operating system says a process started, as text to compare: a pid is used again after a
 * reboot or once its process has ended, but never with the same start. Undefined when no such process
 * runs, or where it cannot be read (Windows).
 */
export function processStart(pid: number): string | undefined {
  try {
    if (process.platform === 'linux') {
      // Field 22 counts clock ticks since boot, so the boot is part of it. The command's name (field 2)
      // may hold spaces and parentheses: read past its last one.
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
      return ticks === undefined ? undefined : `${readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()}:${ticks}`;
    }
    if (process.platform === 'win32') return undefined;
    const started = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { PATH: process.env.PATH, LC_ALL: 'C', TZ: 'UTC' }, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return started.length > 0 ? started : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether the process a pid file names still runs, and is the one that was started: a pid file outlives
 * a reboot or a crash, and its number may then belong to something else, which is never signalled.
 */
const isRunning = (file: PidFile): boolean => isAlive(file.pid) && processStart(file.pid) === file.processStart;

const readPid = (env: Environment, id: string): PidFile | undefined => {
  try {
    const parsed = JSON.parse(readFileSync(pidPath(env, id), 'utf8')) as PidFile;
    return Number.isInteger(parsed.pid) && parsed.pid > 0 ? parsed : undefined;
  } catch {
    return undefined;
  }
};

/** The server's `--host` and `--port` from its args (the server's defaults otherwise). */
const serverAddress = (member: EnvironmentMember): { host: string; port: number } => {
  const args = member.args ?? [];
  const at = (flag: string) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  return { host: at('--host') ?? '127.0.0.1', port: Number(at('--port') ?? 3000) };
};

const answers = async (member: EnvironmentMember, timeoutMs = 1_000): Promise<boolean> => {
  const { host, port } = serverAddress(member);
  try {
    const res = await fetch(`http://${host}:${port}/livez`, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok;
  } catch {
    return false;
  }
};

/** The `neusym-server` entry: from the member's workspace, else the fallback root. */
function serverEntry(member: EnvironmentMember, fallbackRoot: string | undefined): string {
  for (const from of [member.workspaceDir, ...(fallbackRoot !== undefined ? [fallbackRoot] : [])]) {
    try {
      // The package exports no package.json: find its folder from its entry, then read its bin.
      const entry = createRequire(join(resolve(from), 'noop.js')).resolve('@neusym/server');
      const root = packageRoot(pathToFileURL(entry), '@neusym/server');
      const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { bin?: Record<string, string> };
      const bin = pkg.bin?.['neusym-server'];
      if (bin !== undefined) return resolve(root, bin);
    } catch {
      // Not installed there: try the next place.
    }
  }
  throw new Error(`Member "${member.id}" runs the server, but @neusym/server is not installed for its workspace.`);
}

/** The command a member runs: the server, or `neusym work <workspace> --watch`, under its launcher. */
function commandOf(member: EnvironmentMember, fallbackRoot: string | undefined): readonly string[] {
  const own =
    member.run === 'server'
      ? [process.execPath, serverEntry(member, fallbackRoot), member.workspaceDir, ...(member.args ?? [])]
      : [process.execPath, fileURLToPath(new URL('../index.js', import.meta.url)), 'work', member.workspaceDir, '--watch', ...(member.args ?? [])];
  return [...(member.launcher ?? []), ...own];
}

/** Members in start order: the server first. */
const startOrder = (env: Environment): readonly EnvironmentMember[] => [
  ...env.members.filter((m) => m.run === 'server'),
  ...env.members.filter((m) => m.run !== 'server'),
];

/**
 * Starts every member that is not running, the server first (waiting until it answers), each as a
 * detached process with its env file, a pid file and a log (owner-only) in the run folder. Returns
 * the ids it started; a member already running is left alone, and a pid file whose process has ended is
 * replaced.
 */
export async function environmentUp(
  env: Environment,
  fallbackRoot: string | undefined,
  hostEnv: Readonly<Record<string, string | undefined>>,
  options: { readonly serverWaitMs?: number } = {}
): Promise<readonly string[]> {
  mkdirSync(env.runDir, { recursive: true, mode: 0o700 });
  chmodSync(env.runDir, 0o700);
  const started: string[] = [];
  for (const member of startOrder(env)) {
    const current = readPid(env, member.id);
    if (current !== undefined && isRunning(current)) continue;
    const [cmd, ...args] = commandOf(member, fallbackRoot);
    const log = openSync(logPath(env, member.id), 'a', 0o600);
    try {
      const child = spawn(cmd!, args, {
        cwd: member.workspaceDir,
        env: memberEnv(member, hostEnv) as NodeJS.ProcessEnv,
        detached: true,
        stdio: ['ignore', log, log],
      });
      if (child.pid === undefined) throw new Error(`Member "${member.id}" could not be started.`);
      child.unref();
      const start = processStart(child.pid);
      const pidFile: PidFile = { pid: child.pid, startedAt: new Date().toISOString(), run: member.run, ...(start !== undefined ? { processStart: start } : {}) };
      writeFileSync(pidPath(env, member.id), JSON.stringify(pidFile) + '\n', { mode: 0o600 });
      started.push(member.id);
    } finally {
      closeSync(log);
    }
    if (member.run === 'server') {
      const deadline = Date.now() + (options.serverWaitMs ?? 30_000);
      while (!(await answers(member, 500))) {
        const file = readPid(env, member.id);
        if (file === undefined || !isRunning(file)) throw new Error(`The server member "${member.id}" stopped while starting; see ${logPath(env, member.id)}.`);
        if (Date.now() > deadline) throw new Error(`The server member "${member.id}" did not answer in time; see ${logPath(env, member.id)}.`);
        await new Promise((r) => setTimeout(r, 200));
      }
    }
  }
  return started;
}

export interface EnvironmentStopped {
  readonly stopped: readonly string[];
  /** Members that still run (this user may not signal them, or they outlived SIGKILL); their pid files are kept. */
  readonly stillRunning: readonly string[];
}

/** Sends a signal to a member's process group (the member and anything it started), else to the member. */
function signal(pid: number, name: NodeJS.Signals): void {
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, name);
      return;
    } catch {
      // Gone meanwhile, or not this user's to signal: whether it still runs is checked next.
    }
  }
}

/**
 * Stops every running member, in reverse start order (SIGTERM, then SIGKILL after `graceMs`). Only the
 * process a member was started as is signalled: a pid file whose process has ended is just removed.
 */
export async function environmentDown(env: Environment, options: { readonly graceMs?: number } = {}): Promise<EnvironmentStopped> {
  const stopped: string[] = [];
  const stillRunning: string[] = [];
  const ended = async (file: PidFile, withinMs: number): Promise<boolean> => {
    const deadline = Date.now() + withinMs;
    while (isRunning(file)) {
      if (Date.now() >= deadline) return false;
      await new Promise((r) => setTimeout(r, 100));
    }
    return true;
  };
  for (const member of [...startOrder(env)].reverse()) {
    const current = readPid(env, member.id);
    if (current === undefined) continue;
    if (isRunning(current)) {
      signal(current.pid, 'SIGTERM');
      if (!(await ended(current, options.graceMs ?? 10_000))) {
        signal(current.pid, 'SIGKILL');
        if (!(await ended(current, 2_000))) {
          stillRunning.push(member.id);
          continue;
        }
      }
      stopped.push(member.id);
    }
    rmSync(pidPath(env, member.id), { force: true });
  }
  return { stopped, stillRunning };
}

/** Each member: whether it runs, its pid, how long it has run, and whether the server answers. */
export async function environmentStatus(env: Environment): Promise<readonly MemberStatus[]> {
  const out: MemberStatus[] = [];
  for (const member of env.members) {
    const current = existsSync(env.runDir) ? readPid(env, member.id) : undefined;
    const running = current !== undefined && isRunning(current);
    out.push({
      id: member.id,
      run: member.run,
      running,
      ...(running ? { pid: current!.pid, startedAt: current!.startedAt, upForMs: Date.now() - Date.parse(current!.startedAt) } : {}),
      ...(member.run === 'server' ? { answers: running && (await answers(member)) } : {}),
    });
  }
  return out;
}
