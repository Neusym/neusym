#!/usr/bin/env node
import { existsSync, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectColorDepth, processTerminal } from '@neusym/tui';
import { BuilderAgent } from './agent.js';
import { BuilderApp } from './app.js';
import { folderLabel, loadKitCatalog } from './catalog.js';
import { DraftSession } from './session.js';

export const USAGE = `neusym-build: build a Neusym environment with a builder agent and a kit board.

Usage:
  neusym-build [<workspace-dir>] [--env <builder-env-dir>] [--no-agent]

  <workspace-dir>   The folder whose workspace file you build (default: the current folder).
                    It is created on the first change; an existing file is copied to <file>.bak
                    before the first write.
  --env <dir>       The builder agent's own environment (default: the one shipped with this
                    package, which calls claude-opus-5-5 and needs ANTHROPIC_API_KEY).
  --no-agent        Only the kit board: toggle kits and levels, watch neusym plan.`;

export type BuildArgs =
  | { readonly kind: 'run'; readonly dir: string; readonly envDir?: string; readonly agent: boolean }
  | { readonly kind: 'help' }
  | { readonly kind: 'error'; readonly message: string };

export function parseBuildArgs(argv: readonly string[]): BuildArgs {
  let dir: string | undefined;
  let envDir: string | undefined;
  let agent = true;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '-h' || a === '--help') return { kind: 'help' };
    if (a === '--no-agent') agent = false;
    else if (a === '--env') {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) return { kind: 'error', message: '--env needs a folder.' };
      envDir = v;
    } else if (a.startsWith('--')) return { kind: 'error', message: `Unknown option ${a}.` };
    else if (dir === undefined) dir = a;
    else return { kind: 'error', message: `Only one workspace folder, got "${dir}" and "${a}".` };
  }
  return { kind: 'run', dir: dir ?? '.', ...(envDir !== undefined ? { envDir } : {}), agent };
}

function die(text: string): never {
  process.stderr.write(`${text}\n`);
  process.exit(1);
}

/** Sends what the process would print into the conversation log, so it cannot tear the screen. */
function captureConsole(sink: (text: string) => void): () => void {
  const saved = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug };
  const to = (...parts: unknown[]) => sink(parts.map((p) => (typeof p === 'string' ? p : p instanceof Error ? p.message : JSON.stringify(p))).join(' '));
  Object.assign(console, { log: to, info: to, warn: to, error: to, debug: to });
  return () => Object.assign(console, saved);
}

export async function main(argv: readonly string[]): Promise<void> {
  const args = parseBuildArgs(argv);
  if (args.kind === 'help') {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  if (args.kind === 'error') die(`${args.message}\n\n${USAGE}`);
  if (!process.stdin.isTTY || !process.stdout.isTTY) die('neusym-build needs an interactive terminal (stdin and stdout must be a TTY).');

  const dir = resolve(args.dir);
  if (existsSync(dir) && !statSync(dir).isDirectory()) die(`${dir} is not a folder.`);
  // In a checkout the repository root resolves the kits; installed, the workspace's own node_modules do.
  const fallbackRoot = fileURLToPath(new URL('../../../..', import.meta.url));
  const defaultEnv = fileURLToPath(new URL('../../env', import.meta.url));
  const envDir = args.envDir !== undefined ? resolve(args.envDir) : defaultEnv;
  const catalog = loadKitCatalog(dir, [fallbackRoot]);
  if (catalog.kits.length === 0) die(`No Neusym kits are installed where ${dir} resolves packages (node_modules/@neusym/kit-*).`);
  const session = new DraftSession(dir, catalog, fallbackRoot);

  const keyMissing = args.envDir === undefined && !process.env.ANTHROPIC_API_KEY;
  const agentOff = !args.agent
    ? 'started with --no-agent.'
    : keyMissing
      ? 'ANTHROPIC_API_KEY is not set (the shipped builder environment calls claude-opus-5-5).'
      : undefined;

  let app: BuilderApp | undefined;
  const restoreConsole = captureConsole((text) => app?.dispatch({ t: 'log', text }));
  app = new BuilderApp({
    io: processTerminal(process.stdin, process.stdout),
    depth: detectColorDepth(process.env),
    session,
    folder: folderLabel(dir),
    ...(agentOff === undefined
      ? { openAgent: (hooks) => BuilderAgent.open({ envDir, session, fallbackRoot, ...hooks }) }
      : { agentOff }),
  });
  const quit = () => app?.stop();
  process.once('SIGTERM', quit);
  process.once('SIGHUP', quit);
  process.once('uncaughtException', (err) => {
    app?.stop();
    restoreConsole();
    process.stderr.write(`${err.stack ?? err.message}\n`);
    process.exit(1);
  });
  try {
    await app.start();
  } finally {
    restoreConsole();
  }
  const d = session.draft;
  const plan = session.plan;
  process.stdout.write(
    existsSync(d.file)
      ? `${d.file}: ${d.level}, ${d.kits.length} kits, plan ${plan === undefined ? 'not run' : plan.ok ? 'passes' : `fails (${plan.errors.length} errors)`}.\n`
      : `Nothing written in ${dir}.\n`
  );
}

const isEntrypoint = process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  void main(process.argv.slice(2)).then(
    () => process.exit(0),
    (err: unknown) => die(err instanceof Error ? err.message : String(err))
  );
}
