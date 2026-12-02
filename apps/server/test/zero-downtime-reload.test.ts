import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { KernelSupervisor } from '@neusym/loader';
import { createOperatorServer, openServerWorkspace } from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');

const BASE_KITS = [
  '@neusym/kit-intake@0.1.0',
  '@neusym/kit-tasks@0.1.0',
  '@neusym/kit-harness@0.1.0',
  '@neusym/kit-tool-gateway@0.1.0',
  '@neusym/kit-secrets@0.1.0',
  '@neusym/kit-budget@0.1.0',
  '@neusym/kit-tenancy@0.1.0',
  '@neusym/kit-injection-guard@0.1.0',
  '@neusym/kit-observability@0.1.0',
  '@neusym/kit-diagnostics@0.1.0',
  '@neusym/kit-goals@0.1.0',
  '@neusym/kit-artifacts@0.1.0',
  '@neusym/kit-validators@0.1.0',
  '@neusym/kit-completion-gate@0.1.0',
  '@neusym/kit-action-gate@0.1.0',
  '@neusym/kit-operation-journal@0.1.0',
  '@neusym/kit-audit-ledger@0.1.0',
  '@neusym/kit-approvals@0.1.0',
];

function writeWorkspace(dir: string, extraKits: readonly string[] = [], profile = 'test'): void {
  writeFileSync(
    join(dir, 'workspace.json'),
    JSON.stringify(
      {
        level: 'commit',
        profile,
        kits: [...BASE_KITS, ...extraKits],
        grants: { systemStore: ['tenancy'] },
      },
      null,
      2
    )
  );
}

describe('Zero-Downtime KernelSupervisor & POST /admin/reload', () => {
  it('hot-reloads added kits with zero dropped requests, preserves active generation on invalid shadow config, and enforces RBAC admin:reload', async () => {
    const wsDir = mkdtempSync(join(tmpdir(), 'neusym-hot-reload-'));
    writeWorkspace(wsDir);

    const supervisor = new KernelSupervisor({
      openWorkspace: () => openServerWorkspace(wsDir, { fallbackRoot: repoRoot }),
    });
    await supervisor.start();

    const srv = createOperatorServer({
      kernel: supervisor.kernel,
      getKernel: () => supervisor.kernel,
      reloadWorkspace: () => supervisor.reload(),
      tokens: {
        'admin-op': {
          tenantId: 't-reload',
          actorId: 'ops-admin',
          roles: ['operator'],
        },
        'scoped-readonly': {
          tenantId: 't-reload',
          actorId: 'ops-ro',
          roles: ['operator'],
          permissions: ['tasks:read'],
        },
      },
    });
    const bound = await srv.listen(0, '127.0.0.1');

    try {
      // 1. Scoped token lacking `admin:reload` is denied with 403 INSUFFICIENT_PERMISSIONS
      const deniedReload = await fetch(`${bound.url}/admin/reload`, {
        method: 'POST',
        headers: { authorization: 'Bearer scoped-readonly' },
      });
      assert.equal(deniedReload.status, 403);
      const deniedBody = (await deniedReload.json()) as { error?: string };
      assert.equal(deniedBody.error, 'INSUFFICIENT_PERMISSIONS');

      // 2. Generation 1 does not have `@neusym/kit-constraints` loaded -> GET /constraints returns 503 PORT_UNAVAILABLE
      const constraintsBefore = await fetch(`${bound.url}/constraints`, {
        headers: { authorization: 'Bearer admin-op' },
      });
      assert.equal(constraintsBefore.status, 503);

      // 3. Broken workspace config fails shadow boot cleanly while active Generation 1 keeps serving 200 OK
      writeWorkspace(wsDir, [], 'nonexistent-broken-profile');
      const failedReload = await fetch(`${bound.url}/admin/reload`, {
        method: 'POST',
        headers: { authorization: 'Bearer admin-op' },
      });
      assert.equal(failedReload.status, 400);
      const failedBody = (await failedReload.json()) as { error?: string };
      assert.equal(failedBody.error, 'RELOAD_FAILED');
      assert.equal(supervisor.generation, 1);

      const healthyAfterFailedReload = await fetch(`${bound.url}/tasks`, {
        headers: { authorization: 'Bearer admin-op' },
      });
      assert.equal(healthyAfterFailedReload.status, 200);

      // 4. Valid workspace update adding `@neusym/kit-constraints@0.1.0` swaps atomically to Generation 2 with zero dropped requests
      writeWorkspace(wsDir, ['@neusym/kit-constraints@0.1.0'], 'test');
      const [reloadRes, ...concurrentReads] = await Promise.all([
        fetch(`${bound.url}/admin/reload`, {
          method: 'POST',
          headers: { authorization: 'Bearer admin-op' },
        }),
        ...Array.from({ length: 6 }, () =>
          fetch(`${bound.url}/tasks`, {
            headers: { authorization: 'Bearer admin-op' },
          })
        ),
      ]);

      assert.equal(reloadRes.status, 200);
      const reloadJson = (await reloadRes.json()) as {
        reloaded: boolean;
        generation: number;
        kits: string[];
      };
      assert.equal(reloadJson.reloaded, true);
      assert.equal(reloadJson.generation, 2);
      assert.ok(reloadJson.kits.includes('constraints'));

      for (const readRes of concurrentReads) {
        assert.equal(readRes.status, 200);
      }

      // Generation 2 now serves `/constraints`!
      const constraintsAfter = await fetch(`${bound.url}/constraints`, {
        headers: { authorization: 'Bearer admin-op' },
      });
      assert.equal(constraintsAfter.status, 200);
    } finally {
      await srv.close();
      await supervisor.close();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });
});

describe('a reload while work is running', () => {
  it('a request that started before the swap ends on its own kernel, which stays open until it has', async () => {
    const wsDir = mkdtempSync(join(tmpdir(), 'neusym-reload-pin-'));
    writeWorkspace(wsDir);
    const supervisor = new KernelSupervisor({
      openWorkspace: () => openServerWorkspace(wsDir, { fallbackRoot: repoRoot }),
    });
    await supervisor.start();
    const internalErrors: unknown[] = [];
    const srv = createOperatorServer({
      kernel: supervisor.kernel,
      workspace: supervisor,
      tokens: { op: { tenantId: 't-pin', actorId: 'op', roles: ['operator'] } },
      onInternalError: (err) => internalErrors.push(err),
    });
    const bound = await srv.listen(0, '127.0.0.1');
    try {
      // POST /tasks sends its headers and part of its body, so the request is running (it has taken
      // the tasks port) when the reload swaps kernels; the rest of the body follows the swap.
      const body = JSON.stringify({ prompt: 'started before the reload' });
      let pending: ReturnType<typeof request> | undefined;
      const response = new Promise<{ status: number; body: string }>((resolveRes, reject) => {
        pending = request(
          {
            host: '127.0.0.1',
            port: Number(new URL(bound.url).port),
            method: 'POST',
            path: '/tasks',
            headers: { authorization: 'Bearer op', 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
          },
          (res) => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', (c: string) => (text += c));
            res.on('end', () => resolveRes({ status: res.statusCode ?? 0, body: text }));
          }
        );
        pending.on('error', reject);
      });
      pending!.write(body.slice(0, 10));
      await new Promise((r) => setTimeout(r, 300));

      const outcome = await supervisor.reload();
      let retired = false;
      void outcome.retired.then(() => (retired = true));
      // A request that starts after the swap runs on the new kernel.
      const later = await fetch(`${bound.url}/tasks`, { headers: { authorization: 'Bearer op' } });
      assert.equal(later.status, 200);
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(retired, false, 'the old generation is not closed while a request still runs on it');

      pending!.end(body.slice(10));
      const res = await response;
      assert.equal(res.status, 201, res.body);
      assert.equal((JSON.parse(res.body) as { task: { prompt: string } }).task.prompt, 'started before the reload');
      assert.deepEqual(internalErrors, []);
      await outcome.retired;
    } finally {
      await srv.close();
      await supervisor.close();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });
});
