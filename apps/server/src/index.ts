#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IDENTITY_PORT, type IdentityEngine } from '@nsym/contract-identity';
import { createOperatorServer, type ServerPrincipal } from './server.js';
import { openServerWorkspace } from './workspace.js';

export * from './workspace.js';
export * from './server.js';
export * from './route-policy.js';
export * from './waiting.js';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const wsDir = args[0];
  if (!wsDir) {
    console.error('Usage: nsym-server <workspace-dir> [--port 3000] [--host 127.0.0.1]');
    process.exit(1);
  }
  const portIdx = args.indexOf('--port');
  const hostIdx = args.indexOf('--host');
  const intervalIdx = args.indexOf('--worker-interval-ms');
  const watch = args.includes('--watch');
  const port = portIdx >= 0 && args[portIdx + 1] ? Number(args[portIdx + 1]) : 3000;
  const host = hostIdx >= 0 && args[hostIdx + 1] ? args[hostIdx + 1]! : '127.0.0.1';
  const intervalMs =
    intervalIdx >= 0 && args[intervalIdx + 1] && /^\d+$/.test(args[intervalIdx + 1]!)
      ? Number(args[intervalIdx + 1]!)
      : undefined;

  const fallbackRoot = fileURLToPath(new URL('../../../..', import.meta.url));
  const ws = await openServerWorkspace(resolve(wsDir), { fallbackRoot });

  const token = process.env.NSYM_OPERATOR_TOKEN?.trim();
  const identity = ws.kernel.getPort<IdentityEngine>(IDENTITY_PORT);
  if (!token && !identity) {
    await ws.close();
    console.error(
      'NSYM_OPERATOR_TOKEN environment variable must be set (or an identity@1 engine bound in the workspace profile) to start nsym-server.'
    );
    process.exit(1);
  }
  const tenantId = process.env.NSYM_TENANT_ID ?? 'default';
  const tokens: Record<string, ServerPrincipal> = token
    ? { [token]: { tenantId, actorId: 'operator', roles: ['operator', 'approver', 'client'] } }
    : {};

  const srv = createOperatorServer({
    kernel: ws.kernel,
    tokens,
    clock: ws.clock,
    ids: ws.ids,
    ...(watch
      ? {
          workerLoop: {
            enabled: true,
            ...(intervalMs !== undefined ? { intervalMs } : {}),
          },
        }
      : {}),
  });
  const bound = await srv.listen(port, host);
  console.log(`nsym-server listening on ${bound.url} (level: ${ws.level})`);

  const shutdown = async () => {
    await srv.close();
    await ws.close();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  void main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
