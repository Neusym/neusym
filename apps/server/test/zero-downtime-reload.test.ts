import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { KernelSupervisor } from '@nsym/loader';
import { createOperatorServer, openServerWorkspace } from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');

const BASE_KITS = [
  '@nsym/kit-intake@0.1.0',
  '@nsym/kit-tasks@0.1.0',
  '@nsym/kit-harness@0.1.0',
  '@nsym/kit-tool-gateway@0.1.0',
  '@nsym/kit-secrets@0.1.0',
  '@nsym/kit-budget@0.1.0',
  '@nsym/kit-tenancy@0.1.0',
  '@nsym/kit-injection-guard@0.1.0',
  '@nsym/kit-observability@0.1.0',
  '@nsym/kit-diagnostics@0.1.0',
  '@nsym/kit-goals@0.1.0',
  '@nsym/kit-artifacts@0.1.0',
  '@nsym/kit-validators@0.1.0',
  '@nsym/kit-completion-gate@0.1.0',
  '@nsym/kit-action-gate@0.1.0',
  '@nsym/kit-operation-journal@0.1.0',
  '@nsym/kit-audit-ledger@0.1.0',
  '@nsym/kit-approvals@0.1.0',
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

describe('WP 5.2: Zero-Downtime KernelSupervisor & POST /admin/reload', () => {
  it('hot-reloads added kits with zero dropped requests, preserves active generation on invalid shadow config, and enforces RBAC admin:reload', async () => {
    const wsDir = mkdtempSync(join(tmpdir(), 'nsym-hot-reload-'));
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

      // 2. Generation 1 does not have `@nsym/kit-constraints` loaded -> GET /constraints returns 503 PORT_UNAVAILABLE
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

      // 4. Valid workspace update adding `@nsym/kit-constraints@0.1.0` swaps atomically to Generation 2 with zero dropped requests
      writeWorkspace(wsDir, ['@nsym/kit-constraints@0.1.0'], 'test');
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
