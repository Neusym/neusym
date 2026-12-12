import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { createOperatorServer, openServerWorkspace } from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');

async function post(baseUrl: string, path: string, token: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe('@neusym/server POST /signals/resolve', () => {
  it('lets an operator wake a task parked on an external signal, once per resolution id', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-srv-signals-'));
    writeFileSync(
      join(dir, 'workspace.json'),
      JSON.stringify({
        name: 'signals-ws',
        level: 'review',
        profile: 'test',
        kits: [
          '@neusym/kit-tenancy@0.1.0',
          '@neusym/kit-secrets@0.1.0',
          '@neusym/kit-injection-guard@0.1.0',
          '@neusym/kit-budget@0.1.0',
          '@neusym/kit-tasks@0.1.0',
          '@neusym/kit-tool-gateway@0.1.0',
        ],
        grants: { systemStore: ['tenancy'] },
      })
    );
    const booted = await openServerWorkspace(dir, { fallbackRoot: repoRoot, env: {} });
    const handle = createOperatorServer({
      kernel: booted.kernel,
      tokens: {
        'tok-op': { tenantId: 't1', actorId: 'ops-1', roles: ['operator'] },
        'tok-client': { tenantId: 't1', actorId: 'client-1', roles: ['client'] },
      },
    });
    const { url } = await handle.listen();
    try {
      const tasks = booted.kernel.requirePort<TasksPort>(TASKS_PORT);
      const ctx = booted.kernel.createContext({ tenantId: 't1', actorId: 'ops-1' });
      const task = await tasks.createTask(ctx, { prompt: 'waits for checks' });
      await tasks.transitionTask(ctx, task.id, 'running');
      await tasks.transitionTask(ctx, task.id, 'waiting', { waitingFor: { kind: 'external.checks', ref: 'repo@sha-1' } });
      const signal = { kind: 'external.checks', ref: 'repo@sha-1', resolutionId: 'delivery-1' };

      // Operators only.
      assert.equal((await post(url, '/signals/resolve', 'tok-client', signal)).status, 403);
      // A kit's own kind, or malformed input, is refused.
      for (const kind of ['approval', 'choice']) {
        const reserved = await post(url, '/signals/resolve', 'tok-op', { ...signal, kind });
        assert.deepEqual([reserved.status, reserved.body.error], [403, 'SIGNAL_KIND_RESERVED'], kind);
      }
      const missing = await post(url, '/signals/resolve', 'tok-op', { kind: 'external.checks', ref: 'repo@sha-1' });
      assert.deepEqual([missing.status, missing.body.error], [400, 'INVALID_SIGNAL']);
      const malformed = await post(url, '/signals/resolve', 'tok-op', { ...signal, ref: 'has space' });
      assert.deepEqual([malformed.status, malformed.body.error], [400, 'INVALID_SIGNAL']);
      assert.equal((await tasks.getTask(ctx, task.id))?.status, 'waiting');

      // Resolved: the task is queued before the answer comes back.
      const first = await post(url, '/signals/resolve', 'tok-op', signal);
      assert.equal(first.status, 201);
      assert.deepEqual(first.body, { ...signal, duplicate: false });
      const woken = await tasks.getTask(ctx, task.id);
      assert.equal(woken?.status, 'queued');
      assert.equal(woken?.signal?.resolvedBy, 'ops-1');

      // The same delivery again changes nothing; the same id for another signal conflicts.
      const again = await post(url, '/signals/resolve', 'tok-op', signal);
      assert.deepEqual([again.status, again.body.duplicate], [200, true]);
      const conflict = await post(url, '/signals/resolve', 'tok-op', { ...signal, ref: 'repo@sha-2' });
      assert.deepEqual([conflict.status, conflict.body.error], [409, 'SIGNAL_RESOLUTION_MISMATCH']);
    } finally {
      await handle.close();
      await booted.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
