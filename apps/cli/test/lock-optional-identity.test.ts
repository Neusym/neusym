import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { planWorkspaceDir, runCli } from '../src/index.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

const MINIMAL_KITS = [
  '@neusym/kit-harness@0.1.0',
  '@neusym/kit-tasks@0.1.0',
  '@neusym/kit-tool-gateway@0.1.0',
  '@neusym/kit-budget@0.1.0',
  '@neusym/kit-secrets@0.1.0',
  '@neusym/kit-tenancy@0.1.0',
  '@neusym/kit-injection-guard@0.1.0',
];

describe('neusym lock optional identity driver handling', () => {
  it('succeeds on CLI-only workspaces when the profile identity driver is not installed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-lock-opt-id-'));
    try {
      // Custom profile mirroring `local` where `identity` points to an uninstalled driver package
      writeFileSync(
        join(dir, 'cli-only.profile.json'),
        JSON.stringify(
          {
            id: 'cli-only',
            version: '0.1.0',
            bindings: {
              store: { driver: '@neusym/driver-store-memory', config: {}, secrets: {} },
              bus: { driver: '@neusym/driver-bus-inproc', config: {}, secrets: {} },
              vault: { driver: '@neusym/driver-vault-env', config: {}, secrets: {} },
              blobs: { driver: '@neusym/driver-blobs-memory', config: {}, secrets: {} },
              model: { driver: '@neusym/driver-model-scripted', config: {}, secrets: {} },
              telemetry: { driver: '@neusym/driver-telemetry-memory', config: {}, secrets: {} },
              identity: { driver: '@neusym/driver-identity-not-installed', config: {}, secrets: {} },
            },
          },
          null,
          2
        )
      );
      writeFileSync(
        join(dir, 'workspace.json'),
        JSON.stringify(
          {
            level: 'review',
            profile: './cli-only.profile.json',
            kits: MINIMAL_KITS,
            grants: { systemStore: ['tenancy'] },
          },
          null,
          2
        )
      );

      const planned = await planWorkspaceDir(dir, REPO_ROOT);
      assert.equal(planned.level, 'review');

      const lockRes = await runCli(['lock', dir, '--write'], REPO_ROOT);
      assert.equal(lockRes.exitCode, 0);
      const lock = JSON.parse(readFileSync(join(dir, 'neusym.lock.json'), 'utf8')) as {
        packages: Record<string, string>;
      };
      assert.equal(lock.packages['@neusym/driver-identity-not-installed@0.1.0'], undefined);
      assert.ok(lock.packages['@neusym/kit-budget@0.1.0']);

      const verifiedPlan = await planWorkspaceDir(dir, REPO_ROOT, {
        packageLockPath: join(dir, 'neusym.lock.json'),
      });
      assert.equal(verifiedPlan.level, 'review');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still pins the identity driver in neusym.lock.json when it IS installed (e.g. local profile)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-lock-with-id-'));
    try {
      writeFileSync(
        join(dir, 'workspace.json'),
        JSON.stringify(
          {
            level: 'review',
            profile: 'local',
            kits: MINIMAL_KITS,
            grants: { systemStore: ['tenancy'] },
          },
          null,
          2
        )
      );
      const lockRes = await runCli(['lock', dir, '--write'], REPO_ROOT);
      assert.equal(lockRes.exitCode, 0);
      const lock = JSON.parse(readFileSync(join(dir, 'neusym.lock.json'), 'utf8')) as {
        packages: Record<string, string>;
      };
      assert.ok(
        lock.packages['@neusym/driver-identity-local-token@0.1.0'],
        'installed identity driver must still be locked for neusym-server'
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
