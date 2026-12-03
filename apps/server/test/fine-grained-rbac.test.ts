import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { createOperatorServer, openServerWorkspace } from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');

function createTempWorkspace(extraKits: readonly string[] = [], contextIssuer: readonly string[] = []): string {
  const dir = mkdtempSync(join(tmpdir(), 'neusym-rbac-'));
  writeFileSync(
    join(dir, 'workspace.json'),
    JSON.stringify(
      {
        level: 'commit',
        profile: 'test',
        kits: [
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
          ...extraKits,
        ],
        grants: { systemStore: ['tenancy'], ...(contextIssuer.length > 0 ? { contextIssuer } : {}) },
      },
      null,
      2
    )
  );
  return dir;
}

describe('Fine-Grained RBAC Permissions', () => {
  it('enforces least-privilege permissions on scoped tokens, and preserves legacy role tokens', async () => {
    const wsDir = createTempWorkspace();
    const ws = await openServerWorkspace(wsDir, { fallbackRoot: repoRoot });
    const srv = createOperatorServer({
      kernel: ws.kernel,
      tokens: {
        'full-op-token': {
          tenantId: 't-1',
          actorId: 'ops-full',
          roles: ['operator'],
        },
        'scoped-approvals-only': {
          tenantId: 't-1',
          actorId: 'ops-approvals',
          roles: ['operator'],
          permissions: ['approvals:read', 'approvals:decide'],
        },
        'client-escalation-attempt': {
          tenantId: 't-1',
          actorId: 'client-1',
          roles: ['client'],
          permissions: ['*'],
        },
      },
    });
    const bound = await srv.listen(0, '127.0.0.1');

    try {
      // 1. Scoped operator token (`approvals:read`, `approvals:decide`) succeeds on `/approvals`
      const okApprovals = await fetch(`${bound.url}/approvals`, {
        headers: { authorization: 'Bearer scoped-approvals-only' },
      });
      assert.equal(okApprovals.status, 200);

      // 2. Same scoped operator token is DENIED with 403 INSUFFICIENT_PERMISSIONS on `/budget/kill-switch`!
      const deniedKs = await fetch(`${bound.url}/budget/kill-switch`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer scoped-approvals-only',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ enabled: true, reason: 'unauthorized attempt' }),
      });
      assert.equal(deniedKs.status, 403);
      const deniedBody = (await deniedKs.json()) as { error?: string; code?: string };
      assert.equal(deniedBody.error ?? deniedBody.code, 'INSUFFICIENT_PERMISSIONS');

      // 3. Client token with `permissions: ['*']` CANNOT escalate past `requireRole(['operator'])`!
      const blockedEscalation = await fetch(`${bound.url}/budget/kill-switch`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer client-escalation-attempt',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ enabled: true }),
      });
      assert.equal(blockedEscalation.status, 403);

      // 4. Legacy full operator token (no `permissions` array) retains full operator access
      const fullOpKs = await fetch(`${bound.url}/budget/kill-switch`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer full-op-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ enabled: true, reason: 'scheduled drill' }),
      });
      assert.equal(fullOpKs.status, 200);

      // 5. The server serves no web page: the operator UI is the terminal UI (`@neusym/tui`), a client of this API.
      for (const path of ['/console', '/console/app.js']) {
        const gone = await fetch(`${bound.url}${path}`);
        assert.equal(gone.status, 404, `${path} is not a route`);
        assert.equal(((await gone.json()) as { error?: string }).error, 'NOT_FOUND');
      }
    } finally {
      await srv.close();
      await ws.close();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('keeps the process-wide routes for platform_admin, and platform_admin out of every tenant route', async () => {
    const wsDir = createTempWorkspace(['@neusym/kit-worker-pool@0.1.0'], ['worker-pool']);
    const ws = await openServerWorkspace(wsDir, { fallbackRoot: repoRoot });
    const srv = createOperatorServer({
      kernel: ws.kernel,
      tokens: {
        // Tenant t-1's operator, holding every tenant role, of a server that also serves t-2.
        'tenant-op': { tenantId: 't-1', actorId: 'ops', roles: ['operator', 'approver', 'client'] },
        'other-tenant-op': { tenantId: 't-2', actorId: 'ops', roles: ['operator'] },
        'platform-admin': { tenantId: 't-1', actorId: 'platform-admin', roles: ['platform_admin'] },
      },
    });
    const bound = await srv.listen(0, '127.0.0.1');
    const call = (method: 'GET' | 'POST', path: string, token: string, body?: unknown) =>
      fetch(`${bound.url}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    try {
      // No tenant's operator stops the workers of the whole process.
      for (const token of ['tenant-op', 'other-tenant-op']) {
        const drain = await call('POST', '/workers/drain', token, { timeoutMs: 0 });
        assert.equal(drain.status, 403, token);
        assert.equal(((await drain.json()) as { error?: string }).error, 'FORBIDDEN');
      }
      // Its tenant routes still work.
      assert.equal((await call('POST', '/workers/run-pending', 'tenant-op')).status, 200);

      // The platform admin drains them...
      const drained = await call('POST', '/workers/drain', 'platform-admin', { timeoutMs: 0 });
      assert.equal(drained.status, 200, await drained.clone().text());

      // ...but is no tenant's operator, approver or client: not even the client routes take it.
      for (const [method, path, body] of [
        ['GET', '/tasks', undefined],
        ['POST', '/tasks', { prompt: 'as the platform admin' }],
        ['GET', '/approvals', undefined],
        ['POST', '/workers/run-pending', undefined],
      ] as const) {
        const res = await call(method, path, 'platform-admin', body);
        assert.equal(res.status, 403, `${method} ${path}`);
        assert.equal(((await res.json()) as { error?: string }).error, 'FORBIDDEN', `${method} ${path}`);
      }
    } finally {
      await srv.close();
      await ws.close();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });
});
