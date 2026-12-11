import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { planWorkspaceDir } from '../src/index.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

describe('neusym plan aggregated missing package diagnostics', () => {
  it('reports every missing kit and selected driver package in one error with a single npm install hint', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-plan-missing-'));
    try {
      writeFileSync(
        join(dir, 'missing-drivers.profile.json'),
        JSON.stringify(
          {
            id: 'missing-drivers',
            version: '0.1.0',
            bindings: {
              store: { driver: '@neusym/driver-store-missing-a', config: {}, secrets: {} },
              bus: { driver: '@neusym/driver-bus-missing-b', config: {}, secrets: {} },
              vault: { driver: '@neusym/driver-vault-missing-c', config: {}, secrets: {} },
              blobs: { driver: '@neusym/driver-blobs-missing-d', config: {}, secrets: {} },
              model: { driver: '@neusym/driver-model-scripted', config: {}, secrets: {} },
              telemetry: { driver: '@neusym/driver-telemetry-memory', config: {}, secrets: {} },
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
            profile: './missing-drivers.profile.json',
            kits: [
              '@neusym/kit-harness@0.1.0',
              '@neusym/kit-tasks@0.1.0',
              '@neusym/kit-tool-gateway@0.1.0',
              '@neusym/kit-budget@0.1.0',
              '@neusym/kit-secrets@0.1.0',
              '@neusym/kit-tenancy@0.1.0',
              '@neusym/kit-injection-guard@0.1.0',
              '@neusym/kit-not-installed-one@0.1.0',
              '@neusym/kit-not-installed-two@0.1.0',
            ],
            grants: { systemStore: ['tenancy'] },
          },
          null,
          2
        )
      );

      let caught: (Error & { code?: string; missingPackages?: string[] }) | undefined;
      try {
        await planWorkspaceDir(dir, REPO_ROOT);
      } catch (err) {
        caught = err as Error & { code?: string; missingPackages?: string[] };
      }

      assert.ok(caught, 'planWorkspaceDir must throw when packages are missing');
      assert.equal(caught.code, 'MISSING_WORKSPACE_PACKAGES');
      assert.deepEqual(caught.missingPackages, [
        '@neusym/driver-blobs-missing-d',
        '@neusym/driver-bus-missing-b',
        '@neusym/driver-store-missing-a',
        '@neusym/driver-vault-missing-c',
        '@neusym/kit-not-installed-one',
        '@neusym/kit-not-installed-two',
      ]);
      assert.match(caught.message, /npm install @neusym\/driver-blobs-missing-d/);
      assert.match(caught.message, /@neusym\/kit-not-installed-one/);
      assert.match(caught.message, /@neusym\/kit-not-installed-two/);
      assert.match(caught.message, /driver \(store\): @neusym\/driver-store-missing-a/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
