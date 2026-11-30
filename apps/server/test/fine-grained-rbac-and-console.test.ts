import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { createOperatorServer, openServerWorkspace } from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');

function createTempWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'neusym-rbac-console-'));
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
        ],
        grants: { systemStore: ['tenancy'] },
      },
      null,
      2
    )
  );
  return dir;
}

describe('WP 3.4: Fine-Grained RBAC Permissions & CSP-Hardened Operator Console', () => {
  it('enforces least-privilege permissions on scoped tokens, preserves legacy role tokens, and serves CSP-hardened /console UI', async () => {
    const wsDir = createTempWorkspace();
    const ws = await openServerWorkspace(wsDir, { fallbackRoot: repoRoot });
    const srv = createOperatorServer({
      kernel: ws.kernel,
      consoleTitle: 'Acme Ops Control Plane',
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

      // 5. Interactive Operator Console (`GET /console` & `GET /console/app.js`) served with strict CSP
      const htmlResp = await fetch(`${bound.url}/console`);
      assert.equal(htmlResp.status, 200);
      assert.ok(htmlResp.headers.get('content-security-policy')?.includes("script-src 'self'"));
      const htmlText = await htmlResp.text();
      assert.ok(htmlText.includes('Acme Ops Control Plane'));
      assert.ok(htmlText.includes('/console/app.js'));

      const jsResp = await fetch(`${bound.url}/console/app.js`);
      assert.equal(jsResp.status, 200);
      assert.ok(jsResp.headers.get('content-type')?.includes('application/javascript'));
      const jsText = await jsResp.text();
      assert.ok(jsText.includes('/approvals/'));
    } finally {
      await srv.close();
      await ws.close();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });
});
