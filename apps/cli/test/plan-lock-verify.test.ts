import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { planWorkspaceDir, runCli } from '../src/index.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

function writeMinimalWorkspace(dir: string): void {
  writeFileSync(
    join(dir, 'workspace.json'),
    JSON.stringify(
      {
        level: 'review',
        profile: 'test',
        kits: [
          '@neusym/kit-harness@0.1.0',
          '@neusym/kit-tasks@0.1.0',
          '@neusym/kit-tool-gateway@0.1.0',
          '@neusym/kit-budget@0.1.0',
          '@neusym/kit-secrets@0.1.0',
          '@neusym/kit-tenancy@0.1.0',
          '@neusym/kit-injection-guard@0.1.0',
        ],
        grants: { systemStore: ['tenancy'] },
      },
      null,
      2
    ),
    'utf8'
  );
}

describe('neusym plan kit & driver package lock verification', () => {
  it('passes with a valid lock and refuses tampered kit or driver digests under NEUSYM_PACKAGE_LOCK', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-plan-lock-'));
    try {
      writeMinimalWorkspace(dir);
      const lockRes = await runCli(['lock', dir, '--write'], REPO_ROOT);
      assert.equal(lockRes.exitCode, 0);
      const lockPath = join(dir, 'neusym.lock.json');

      const okPlan = await planWorkspaceDir(dir, REPO_ROOT, { packageLockPath: lockPath });
      assert.equal(okPlan.level, 'review');

      const originalLock = JSON.parse(readFileSync(lockPath, 'utf8')) as {
        packages: Record<string, string>;
        domainFiles?: Record<string, string>;
      };

      // 1. Corrupt kit digest in lock (simulates tampered kit package on disk)
      const tamperedKitLock = join(dir, 'tampered-kit.lock.json');
      writeFileSync(
        tamperedKitLock,
        JSON.stringify(
          {
            ...originalLock,
            packages: {
              ...originalLock.packages,
              '@neusym/kit-budget@0.1.0': 'sha256:' + '0'.repeat(64),
            },
          },
          null,
          2
        )
      );
      await assert.rejects(
        () => planWorkspaceDir(dir, REPO_ROOT, { packageLockPath: tamperedKitLock }),
        (err: { code?: string; message?: string }) =>
          err.code === 'PACKAGE_DIGEST_MISMATCH' && /kit-budget/.test(err.message ?? '')
      );

      // 2. Corrupt driver digest in lock (simulates tampered driver package on disk)
      const tamperedDriverLock = join(dir, 'tampered-driver.lock.json');
      writeFileSync(
        tamperedDriverLock,
        JSON.stringify(
          {
            ...originalLock,
            packages: {
              ...originalLock.packages,
              '@neusym/driver-store-memory@0.1.0': 'sha256:' + 'f'.repeat(64),
            },
          },
          null,
          2
        )
      );
      await assert.rejects(
        () => planWorkspaceDir(dir, REPO_ROOT, { packageLockPath: tamperedDriverLock }),
        (err: { code?: string; message?: string }) =>
          err.code === 'PACKAGE_DIGEST_MISMATCH' && /driver-store-memory/.test(err.message ?? '')
      );

      // 3. Remove a kit from lock -> PACKAGE_NOT_IN_LOCK
      const missingKitPackages = { ...originalLock.packages };
      delete missingKitPackages['@neusym/kit-secrets@0.1.0'];
      const missingKitLock = join(dir, 'missing-kit.lock.json');
      writeFileSync(missingKitLock, JSON.stringify({ ...originalLock, packages: missingKitPackages }, null, 2));
      await assert.rejects(
        () => planWorkspaceDir(dir, REPO_ROOT, { packageLockPath: missingKitLock }),
        (err: { code?: string; message?: string }) =>
          err.code === 'PACKAGE_NOT_IN_LOCK' && /kit-secrets/.test(err.message ?? '')
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
