import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { QUEUE_PORT } from '@neusym/contract-queue';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import type { Kernel } from '@neusym/kernel';
import { createOperatorServer, openServerWorkspace, parseQueuePruneAfterDays, parseSyncRunWaitMs } from '../src/index.js';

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

  it('prunes closed queue jobs from the worker loop when asked, and reports a queue that cannot', async () => {
    const pruned: number[] = [];
    const loopKernel = (queue: object) =>
      ({
        settleEvents: async () => undefined,
        drainEvents: async () => undefined,
        createContext: (c: { tenantId: string }) => c,
        getPort: (name: string) => (name === QUEUE_PORT ? queue : undefined),
      }) as unknown as Kernel;
    const errors: string[] = [];
    const runLoop = async (queue: object): Promise<void> => {
      const srv = createOperatorServer({
        kernel: loopKernel(queue),
        workerLoop: {
          enabled: true,
          intervalMs: 20,
          pruneCompleted: { olderThanMs: 7 * 86_400_000 },
          onError: (err) => errors.push(err instanceof Error ? err.message : String(err)),
        },
      });
      try {
        await srv.listen(0, '127.0.0.1');
        await new Promise((r) => setTimeout(r, 150));
      } finally {
        await srv.close();
      }
    };

    await runLoop({
      pruneCompleted: async (olderThanMs: number) => {
        pruned.push(olderThanMs);
        return 3;
      },
    });
    // The first tick prunes; the next prune is an hour away however often the loop ticks.
    assert.deepEqual(pruned, [7 * 86_400_000]);
    assert.deepEqual(errors, []);

    await runLoop({});
    assert.deepEqual(errors, ['the bound queue@1 driver cannot prune closed jobs (workerLoop.pruneCompleted).']);

    errors.length = 0;
    await runLoop({ pruneCompleted: async () => Promise.reject(new Error('disk full')) });
    assert.deepEqual(errors, ['pruning closed queue jobs failed: disk full']);
  });

  it('reads NEUSYM_QUEUE_PRUNE_AFTER_DAYS as a positive number of days', () => {
    assert.equal(parseQueuePruneAfterDays(undefined), undefined);
    assert.equal(parseQueuePruneAfterDays('  '), undefined);
    assert.deepEqual(parseQueuePruneAfterDays('7'), { olderThanMs: 7 * 86_400_000 });
    assert.deepEqual(parseQueuePruneAfterDays('0.5'), { olderThanMs: 43_200_000 });
    for (const bad of ['0', '-1', 'seven', '1e3', 'Infinity']) {
      assert.throws(() => parseQueuePruneAfterDays(bad), /NEUSYM_QUEUE_PRUNE_AFTER_DAYS must be a positive number of days/);
    }
  });

  it('reads NEUSYM_SYNC_RUN_WAIT_MS as whole milliseconds', () => {
    assert.equal(parseSyncRunWaitMs(undefined), undefined);
    assert.equal(parseSyncRunWaitMs(''), undefined);
    assert.equal(parseSyncRunWaitMs('0'), 0);
    assert.equal(parseSyncRunWaitMs(' 45000 '), 45_000);
    for (const bad of ['-1', '1.5', '30s', '1e4']) {
      assert.throws(() => parseSyncRunWaitMs(bad), /NEUSYM_SYNC_RUN_WAIT_MS must be a whole number of milliseconds/);
    }
  });
});
