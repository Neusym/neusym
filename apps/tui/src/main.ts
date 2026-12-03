#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectColorDepth, processTerminal } from '@neusym/lib-tui-primitives';
import { createOperatorServer, openServerWorkspace, type ServerPrincipal } from '@neusym/server';
import { App } from './app.js';
import { USAGE, parseTuiArgs } from './args.js';
import { NeusymClient } from './client.js';
import { defaultEnvFile, fileEnvStore } from './envstore.js';
import { packageRoot } from './package-root.js';

function die(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

/** Sends everything the process would print to the screen's Events list instead, so it cannot tear the display. */
function captureConsole(sink: (text: string) => void): () => void {
  const saved = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug };
  const to = (...parts: unknown[]) => sink(parts.map((p) => (typeof p === 'string' ? p : p instanceof Error ? p.message : JSON.stringify(p))).join(' '));
  console.log = to;
  console.info = to;
  console.warn = to;
  console.error = to;
  console.debug = to;
  return () => Object.assign(console, saved);
}

export async function main(argv: readonly string[]): Promise<void> {
  const args = parseTuiArgs(argv, process.env);
  if (args.kind === 'help') {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  if (args.kind === 'error') die(`${args.message}\n\n${USAGE}`);
  if (!process.stdin.isTTY || !process.stdout.isTTY) die('neusym-tui needs an interactive terminal (stdin and stdout must be a TTY).');

  let sink: (text: string) => void = (text) => process.stderr.write(`${text}\n`);
  const log = (text: string) => sink(text);

  let client: NeusymClient;
  let where: string;
  let shutdown: () => Promise<void> = async () => undefined;
  if (args.kind === 'remote') {
    client = new NeusymClient({ baseUrl: args.url, token: args.token });
    where = args.url;
  } else {
    // Kits, drivers and profiles the workspace's own node_modules lack resolve as this package's imports do.
    const fallbackRoot = packageRoot(import.meta.url, '@neusym/tui');
    const ws = await openServerWorkspace(resolve(args.dir), {
      fallbackRoot,
      onDeliveryIssue: (issue) => log(`event delivery for tenant "${issue.tenantId}" failed${issue.retryInMs !== undefined ? `; retrying in ${issue.retryInMs}ms` : ''}`),
    });
    // The token exists only in this process: the server listens on loopback and nothing else holds it.
    const token = randomBytes(24).toString('hex');
    const tokens: Record<string, ServerPrincipal> = { [token]: { tenantId: args.tenantId, actorId: 'operator', roles: ['operator', 'approver', 'client'] } };
    const server = createOperatorServer({
      kernel: ws.kernel,
      tokens,
      clock: ws.clock,
      ids: ws.ids,
      queueRoles: ws.queueRoles,
      onInternalError: (err, request) => log(`${request.method} ${request.path} failed with 500: ${err instanceof Error ? err.message : String(err)}`),
      ...(args.watch ? { workerLoop: { enabled: true, intervalMs: 500, onError: (err: unknown) => log(`worker tick failed: ${err instanceof Error ? err.message : String(err)}`) } } : {}),
    });
    const bound = await server.listen(0, '127.0.0.1');
    client = new NeusymClient({ baseUrl: bound.url, token });
    where = `${basename(resolve(args.dir))} · ${ws.level} · ${args.tenantId}`;
    shutdown = async () => {
      await server.close();
      await ws.close();
    };
  }

  const app = new App({
    client,
    io: processTerminal(process.stdin, process.stdout),
    envStore: fileEnvStore(args.envFile ?? defaultEnvFile(process.env)),
    where,
    depth: detectColorDepth(process.env),
  });
  const restoreConsole = captureConsole((text) => app.dispatch({ t: 'log', text }));
  sink = (text) => app.dispatch({ t: 'log', text });
  const quit = () => app.stop();
  process.once('SIGTERM', quit);
  process.once('SIGHUP', quit);
  process.once('exit', quit);
  process.once('uncaughtException', (err) => {
    app.stop();
    restoreConsole();
    process.stderr.write(`${err.stack ?? err.message}\n`);
    process.exit(1);
  });
  try {
    await app.start();
  } finally {
    app.stop();
    restoreConsole();
    await shutdown();
  }
}

const isEntrypoint = process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  void main(process.argv.slice(2)).then(
    () => process.exit(0),
    (err: unknown) => die(err instanceof Error ? err.message : String(err))
  );
}
