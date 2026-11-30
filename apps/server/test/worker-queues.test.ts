import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { createOperatorServer, openServerWorkspace } from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');

describe('@neusym/server GET /workers/queues (per-queue depth)', () => {
  it("reports the caller tenant's plain and role queues, including roles no workspace serves", async () => {
    const wsDir = mkdtempSync(join(tmpdir(), 'neusym-server-queues-'));
    writeFileSync(
      join(wsDir, 'workspace.json'),
      JSON.stringify({
        level: 'review',
        profile: 'test',
        kits: ['intake', 'tasks', 'harness', 'tool-gateway', 'secrets', 'budget', 'tenancy', 'injection-guard', 'worker-pool'].map(
          (id) => `@neusym/kit-${id}@0.1.0`
        ),
        grants: { systemStore: ['tenancy'], contextIssuer: ['worker-pool'] },
        kitConfigs: {
          tasks: { allowedCreateRoles: ['coder', 'publisher'] },
          'worker-pool': { allowedRoles: ['coder'], serveDefaultQueue: true },
        },
      })
    );
    const ws = await openServerWorkspace(wsDir, {
      fallbackRoot: repoRoot,
      runtimeOverrides: { model: { turns: [] }, vault: { env: {} } },
    });
    const srv = createOperatorServer({
      kernel: ws.kernel,
      queueRoles: ws.queueRoles,
      tokens: {
        'tok-op': { tenantId: 'tenant-a', actorId: 'op', roles: ['operator'] },
        'tok-client': { tenantId: 'tenant-a', actorId: 'c', roles: ['client'] },
      },
    });
    try {
      assert.deepEqual(ws.queueRoles, ['coder', 'publisher']);
      const tasks = ws.kernel.requirePort<TasksPort>(TASKS_PORT);
      const ctxA = ws.kernel.createContext({ tenantId: 'tenant-a', actorId: 'op' });
      await tasks.createTask(ctxA, { prompt: 'publish it', workerRole: 'publisher' });
      // Another tenant's backlog never shows in tenant A's depths.
      const ctxB = ws.kernel.createContext({ tenantId: 'tenant-b', actorId: 'op' });
      await tasks.createTask(ctxB, { prompt: 'publish b', workerRole: 'publisher' });
      await ws.kernel.settleEvents();
      await ws.kernel.drainEvents();

      const { url } = await srv.listen(0, '127.0.0.1');
      const res = await fetch(`${url}/workers/queues?role=reviewer`, { headers: { authorization: 'Bearer tok-op' } });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), {
        tenantId: 'tenant-a',
        queues: [
          { queue: 'tasks', ready: 0, leased: 0, dead: 0 },
          { queue: 'tasks:coder', workerRole: 'coder', ready: 0, leased: 0, dead: 0 },
          { queue: 'tasks:publisher', workerRole: 'publisher', ready: 1, leased: 0, dead: 0 },
          { queue: 'tasks:reviewer', workerRole: 'reviewer', ready: 0, leased: 0, dead: 0 },
        ],
      });

      const bad = await fetch(`${url}/workers/queues?role=Not%20A%20Role`, { headers: { authorization: 'Bearer tok-op' } });
      assert.equal(bad.status, 400);
      assert.equal(((await bad.json()) as { error: string }).error, 'INVALID_WORKER_ROLE');
      const forbidden = await fetch(`${url}/workers/queues`, { headers: { authorization: 'Bearer tok-client' } });
      assert.equal(forbidden.status, 403);
    } finally {
      await srv.close();
      await ws.close();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });
});
