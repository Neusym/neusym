import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';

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

describe('neusym-server reloads its workspace', () => {
  it('POST /admin/reload and SIGHUP boot the changed workspace; SIGTERM stops cleanly', { timeout: 60_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-cli-reload-'));
    writeWorkspace(dir);
    const child = spawn(process.execPath, [serverBin, dir, '--port', '0', '--watch'], {
      env: { ...process.env, NEUSYM_OPERATOR_TOKEN: 'op-token' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (c: string) => (stdout += c));
    child.stderr.setEncoding('utf8').on('data', (c: string) => (stderr += c));
    const waitFor = async (re: RegExp): Promise<RegExpExecArray> => {
      const deadline = Date.now() + 30_000;
      for (;;) {
        const m = re.exec(stdout);
        if (m) return m;
        if (child.exitCode !== null || Date.now() > deadline) throw new Error(`no ${re} in output:\n${stdout}\n${stderr}`);
        await new Promise((r) => setTimeout(r, 50));
      }
    };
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
      assert.equal(code, 0, stderr);
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
