import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { staticServerTokens } from '../src/index.js';

const serverBin = resolve(import.meta.dirname, '../src/index.js');
const KITS = [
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

function writeWorkspace(dir: string, extraKits: readonly string[] = []): void {
  writeFileSync(
    join(dir, 'workspace.json'),
    JSON.stringify({ level: 'commit', profile: 'test', kits: [...KITS, ...extraKits], grants: { systemStore: ['tenancy'] } }, null, 2)
  );
}

/** Starts `neusym-server` on `dir` with `env` added, and reads its output. */
function startServer(dir: string, env: Readonly<Record<string, string>>) {
  const child = spawn(process.execPath, [serverBin, dir, '--port', '0', '--watch'], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const out = { stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8').on('data', (c: string) => (out.stdout += c));
  child.stderr.setEncoding('utf8').on('data', (c: string) => (out.stderr += c));
  const waitFor = async (re: RegExp): Promise<RegExpExecArray> => {
    const deadline = Date.now() + 30_000;
    for (;;) {
      const m = re.exec(out.stdout);
      if (m) return m;
      if (child.exitCode !== null || Date.now() > deadline) throw new Error(`no ${re} in output:\n${out.stdout}\n${out.stderr}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  return { child, out, waitFor };
}

describe('neusym-server reloads its workspace', () => {
  it('POST /admin/reload and SIGHUP boot the changed workspace; SIGTERM stops cleanly', { timeout: 60_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-cli-reload-'));
    writeWorkspace(dir);
    // A server for one tenant: its operator token is also the platform admin that may reload.
    const { child, out, waitFor } = startServer(dir, { NEUSYM_OPERATOR_TOKEN: 'op-token' });
    try {
      const url = (await waitFor(/listening on (http:\/\/[^\s]+)/))[1]!;
      const constraints = () => fetch(`${url}/constraints`, { headers: { authorization: 'Bearer op-token' } });
      assert.equal((await constraints()).status, 503, 'kit-constraints is not loaded yet');

      writeWorkspace(dir, ['@neusym/kit-constraints@0.1.0']);
      const reload = await fetch(`${url}/admin/reload`, { method: 'POST', headers: { authorization: 'Bearer op-token' } });
      assert.equal(reload.status, 200);
      const body = (await reload.json()) as { generation: number; kits: string[] };
      assert.equal(body.generation, 2);
      assert.ok(body.kits.includes('constraints'));
      assert.equal((await constraints()).status, 200);

      child.kill('SIGHUP');
      await waitFor(/reloaded the workspace: generation 3/);
      assert.equal((await fetch(`${url}/readyz`)).status, 200);

      child.kill('SIGTERM');
      const [code] = (await once(child, 'exit')) as [number | null];
      assert.equal(code, 0, out.stderr);
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('with NEUSYM_PLATFORM_ADMIN_TOKEN, only that token reloads; the operator token stays in its tenant', { timeout: 60_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-cli-reload-admin-'));
    writeWorkspace(dir);
    const { child, out, waitFor } = startServer(dir, { NEUSYM_OPERATOR_TOKEN: 'op-token', NEUSYM_PLATFORM_ADMIN_TOKEN: 'admin-token' });
    try {
      const url = (await waitFor(/listening on (http:\/\/[^\s]+)/))[1]!;
      const reload = (token: string) => fetch(`${url}/admin/reload`, { method: 'POST', headers: { authorization: `Bearer ${token}` } });
      const denied = await reload('op-token');
      assert.equal(denied.status, 403);
      assert.equal(((await denied.json()) as { error: string }).error, 'FORBIDDEN');
      assert.equal((await fetch(`${url}/tasks`, { headers: { authorization: 'Bearer op-token' } })).status, 200);

      const reloaded = await reload('admin-token');
      assert.equal(reloaded.status, 200);
      assert.equal(((await reloaded.json()) as { generation: number }).generation, 2);
      assert.equal((await fetch(`${url}/tasks`, { headers: { authorization: 'Bearer admin-token' } })).status, 403);

      child.kill('SIGTERM');
      const [code] = (await once(child, 'exit')) as [number | null];
      assert.equal(code, 0, out.stderr);
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('gives the operator token platform_admin only while no platform admin token is set', () => {
    assert.deepEqual(staticServerTokens({ operatorToken: ' op ', tenantId: 'acme' }), {
      op: { tenantId: 'acme', actorId: 'operator', roles: ['operator', 'approver', 'client', 'platform_admin'] },
    });
    assert.deepEqual(staticServerTokens({ operatorToken: 'op', platformAdminToken: 'admin', tenantId: 'acme' }), {
      op: { tenantId: 'acme', actorId: 'operator', roles: ['operator', 'approver', 'client'] },
      admin: { tenantId: 'acme', actorId: 'platform-admin', roles: ['platform_admin'] },
    });
    assert.deepEqual(staticServerTokens({ platformAdminToken: 'admin', tenantId: 'acme' }), {
      admin: { tenantId: 'acme', actorId: 'platform-admin', roles: ['platform_admin'] },
    });
    // A blank variable is an unset one.
    assert.deepEqual(staticServerTokens({ operatorToken: '  ', platformAdminToken: '', tenantId: 'acme' }), {});
    // One token cannot be both the tenant's operator and the platform admin.
    assert.throws(() => staticServerTokens({ operatorToken: 'same', platformAdminToken: ' same', tenantId: 'acme' }), /must differ/);
  });
});
