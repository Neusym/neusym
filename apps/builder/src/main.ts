#!/usr/bin/env node
import { existsSync, realpathSync, statSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectColorDepth, processTerminal } from '@neusym/lib-tui-primitives';
import { BuilderAgent } from './agent.js';
import { BuilderApp } from './app.js';
import { folderLabel, loadKitCatalog } from './catalog.js';
import { packageRoot } from './package-root.js';
import { DraftSession } from './session.js';
import { tryInEnvironment } from './try.js';

export const USAGE = `neusym-build: build a Neusym environment with a builder agent and a kit board.

Usage:
  neusym-build [<workspace-dir>] [--subscription | --api | --env <builder-env-dir>] [--no-agent]

  <workspace-dir>   The folder whose workspace file you build (default: the current folder).
                    It is created on the first change; an existing file is copied to <file>.bak
                    before the first write.
  --subscription    The builder answers through your installed, logged-in claude CLI, under
                    your Claude plan (no API key). The default when claude is on PATH.
  --api             The builder answers with ANTHROPIC_API_KEY. The default otherwise.
  --env <dir>       Another builder environment (a copy of one of the shipped ones under env/).
  --no-agent        Only the kit board: toggle kits and levels, watch neusym plan.`;

/** Where the builder agent's model answers from. */
export type ModelSource = 'subscription' | 'api';

export type BuildArgs =
  | { readonly kind: 'run'; readonly dir: string; readonly envDir?: string; readonly source?: ModelSource; readonly agent: boolean }
  | { readonly kind: 'help' }
  | { readonly kind: 'error'; readonly message: string };

export function parseBuildArgs(argv: readonly string[]): BuildArgs {
  let dir: string | undefined;
  let envDir: string | undefined;
  let source: ModelSource | undefined;
  let agent = true;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '-h' || a === '--help') return { kind: 'help' };
    if (a === '--no-agent') agent = false;
    else if (a === '--subscription' || a === '--api') {
      const next: ModelSource = a === '--api' ? 'api' : 'subscription';
      if (source !== undefined && source !== next) return { kind: 'error', message: 'Choose one of --subscription and --api.' };
      source = next;
    } else if (a === '--env') {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) return { kind: 'error', message: '--env needs a folder.' };
      envDir = v;
    } else if (a.startsWith('--')) return { kind: 'error', message: `Unknown option ${a}.` };
    else if (dir === undefined) dir = a;
    else return { kind: 'error', message: `Only one workspace folder, got "${dir}" and "${a}".` };
  }
  if (envDir !== undefined && source !== undefined) return { kind: 'error', message: '--env names its own model; leave out --subscription and --api.' };
  return { kind: 'run', dir: dir ?? '.', ...(envDir !== undefined ? { envDir } : {}), ...(source !== undefined ? { source } : {}), agent };
}

/** Whether `command` is an existing file in one of the PATH folders. */
export function onPath(command: string, path: string | undefined): boolean {
  return (path ?? '').split(delimiter).some((dir) => dir.length > 0 && existsSync(join(dir, command)));
}

export type AgentChoice =
  | { readonly on: true; readonly envDir: string; readonly label: string }
  | { readonly on: false; readonly why: string };

/**
 * Which builder environment to open: the one named by --env, else the subscription one when the
 * claude CLI is installed (or asked for), else the API one when a key is set (or asked for).
 */
export function chooseAgent(
  args: Extract<BuildArgs, { kind: 'run' }>,
  envRoot: string,
  env: Readonly<Record<string, string | undefined>>
): AgentChoice {
  if (!args.agent) return { on: false, why: 'started with --no-agent.' };
  if (args.envDir !== undefined) return { on: true, envDir: resolve(args.envDir), label: `environment ${args.envDir}` };
  const hasCli = onPath('claude', env.PATH);
  const hasKey = (env.ANTHROPIC_API_KEY ?? '').length > 0;
  const source = args.source ?? (hasCli ? 'subscription' : hasKey ? 'api' : undefined);
  if (source === 'subscription') {
    return hasCli
      ? { on: true, envDir: join(envRoot, 'subscription'), label: 'claude CLI, your Claude plan' }
      : { on: false, why: 'the claude CLI is not on PATH: install it and log in, or use --api.' };
  }
  if (source === 'api') {
    return hasKey
      ? { on: true, envDir: join(envRoot, 'api'), label: 'Anthropic API key' }
      : { on: false, why: 'ANTHROPIC_API_KEY is not set.' };
  }
  return { on: false, why: 'no model: install and log in to the claude CLI (your Claude plan), or set ANTHROPIC_API_KEY.' };
}

function die(text: string): never {
  process.stderr.write(`${text}\n`);
  process.exit(1);
}

/** Sends what the process would print into the conversation log, so it cannot tear the screen. */
function captureConsole(sink: (text: string) => void): () => void {
  const saved = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug };
  const text = (p: unknown): string => {
    if (typeof p === 'string') return p;
    if (p instanceof Error) return p.message;
    try {
      return JSON.stringify(p) ?? String(p);
    } catch {
      return String(p); // a cycle or a BigInt: never throw inside the code that logged it
    }
  };
  const to = (...parts: unknown[]) => sink(parts.map(text).join(' '));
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
  // Kits the folder's own node_modules lack resolve as this package's imports do: in a checkout
  // through the repository's node_modules; installed, through the builder's own dependencies and
  // every node_modules folder above it.
  const fallbackRoot = packageRoot(import.meta.url, '@neusym/builder');
  const envRoot = join(fallbackRoot, 'env');
  const catalog = loadKitCatalog(dir, [fallbackRoot]);
  if (catalog.kits.length === 0) die(`No Neusym kits are installed where ${dir} resolves packages (no package in its node_modules exports a kit.json).`);
  const session = new DraftSession(dir, catalog, fallbackRoot);
  const choice = chooseAgent(args, envRoot, process.env);

  let app: BuilderApp | undefined;
  const restoreConsole = captureConsole((text) => app?.dispatch({ t: 'log', text }));
  app = new BuilderApp({
    io: processTerminal(process.stdin, process.stdout),
    depth: detectColorDepth(process.env),
    session,
    folder: folderLabel(dir),
    tryPrompt: (prompt) => tryInEnvironment(dir, prompt, fallbackRoot),
    ...(choice.on
      ? { openAgent: (hooks) => BuilderAgent.open({ envDir: choice.envDir, session, fallbackRoot, ...hooks }), agentLabel: choice.label }
      : { agentOff: choice.why }),
  });
  // Node prints process warnings (an experimental SQLite driver, say) straight to stderr, which
  // would draw over the screen; they go to the conversation log instead.
  process.removeAllListeners('warning');
  process.on('warning', (w) => app?.dispatch({ t: 'log', text: `${w.name}: ${w.message}` }));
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
