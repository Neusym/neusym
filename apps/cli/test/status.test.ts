import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { executeCommand, openWorkspace } from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');

describe('@neusym/cli status (per-queue depth)', () => {
  it('shows the depth of the plain queue and every configured or named role queue, served or not', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-cli-status-'));
    const kits = ['intake', 'tasks', 'harness', 'tool-gateway', 'secrets', 'budget', 'tenancy', 'injection-guard', 'worker-pool'].map(
      (id) => `@neusym/kit-${id}@0.1.0`
    );
    writeFileSync(
      join(dir, 'workspace.json'),
      JSON.stringify({
        level: 'review',
        profile: 'test',
        kits,
        grants: { systemStore: ['tenancy'], contextIssuer: ['worker-pool'] },
        kitConfigs: {
          tasks: { allowedCreateRoles: ['coder', 'publisher'] },
          'worker-pool': { allowedRoles: ['coder'], serveDefaultQueue: true },
        },
      })
    );
    const session = await openWorkspace(dir, { fallbackRoot: repoRoot, env: {}, runtimeOverrides: { model: { turns: [] } } });
    try {
      const tasks = session.kernel.requirePort<TasksPort>(TASKS_PORT);
      const ctx = session.newContext();
      await tasks.createTask(ctx, { prompt: 'plain' });
      await tasks.createTask(ctx, { prompt: 'code it', workerRole: 'coder' });
      // No workspace here serves `publisher`: its task waits on its queue, and the depth shows it.
      await tasks.createTask(ctx, { prompt: 'publish it', workerRole: 'publisher' });
      await tasks.createTask(ctx, { prompt: 'publish more', workerRole: 'publisher' });
      await session.flushEvents();

      const res = await executeCommand(session, 'status', ['--role', 'reviewer', '--json']);
      assert.equal(res.exitCode, 0);
      const report = JSON.parse(res.stdout) as {
        tenantId: string;
        queues: Array<{ queue: string; workerRole?: string; ready: number; leased: number; dead: number }>;
      };
      assert.equal(report.tenantId, 'default');
      assert.deepEqual(report.queues, [
        { queue: 'tasks', ready: 1, leased: 0, dead: 0 },
        { queue: 'tasks:coder', workerRole: 'coder', ready: 1, leased: 0, dead: 0 },
        { queue: 'tasks:publisher', workerRole: 'publisher', ready: 2, leased: 0, dead: 0 },
        { queue: 'tasks:reviewer', workerRole: 'reviewer', ready: 0, leased: 0, dead: 0 },
      ]);

      const text = await executeCommand(session, 'status', []);
      assert.match(text.stdout, /task queues of tenant default:/);
      assert.match(text.stdout, /tasks:publisher\s+2\s+0\s+0/);
      await assert.rejects(executeCommand(session, 'status', ['--limit', '3']), /Unknown option "--limit"/);
    } finally {
      await session.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
