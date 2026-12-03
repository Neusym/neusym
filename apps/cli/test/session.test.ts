import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { openWorkspace } from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');

const KITS = ['intake', 'tasks', 'harness', 'tool-gateway', 'secrets', 'budget', 'tenancy', 'injection-guard'].map(
  (id) => `@neusym/kit-${id}@0.1.0`
);

describe('@neusym/cli openWorkspace (the loader opens it)', () => {
  it('loads the drivers a pack asks for, though no kit requires them', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-cli-session-packs-'));
    try {
      mkdirSync(join(dir, 'packs', 'archive'), { recursive: true });
      writeFileSync(
        join(dir, 'packs', 'archive', 'pack.json'),
        JSON.stringify({ id: 'archive', version: '1.0.0', needsPorts: ['blobs@1'], connectors: {}, line: [] })
      );
      writeFileSync(
        join(dir, 'workspace.json'),
        JSON.stringify({ level: 'empty', profile: 'test', kits: [], packs: ['./packs/archive/pack.json'] })
      );
      // Before, the CLI booted the drivers without the packs, so no blobs driver loaded and the pack
      // was refused for a port with no provider.
      const session = await openWorkspace(dir, { fallbackRoot: repoRoot, env: {} });
      try {
        assert.equal(session.kernel.plan.portProviders.get('blobs@1'), 'driver:blobs-memory');
      } finally {
        await session.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ends the secret refresher on close, and when the boot fails after the drivers loaded', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-cli-session-close-'));
    try {
      // `local`: the model driver leases `MODEL_API_KEY` from the vault, and the refresher leases it again.
      writeFileSync(
        join(dir, 'workspace.json'),
        JSON.stringify({ level: 'review', profile: 'local', kits: KITS, grants: { systemStore: ['tenancy'] } })
      );
      // Each lease of the key (vault-env has no renewal: every refresh leases it again) reads it once.
      let keyReads = 0;
      const env: Record<string, string | undefined> = {};
      Object.defineProperty(env, 'MODEL_API_KEY', {
        enumerable: true,
        get: () => {
          keyReads++;
          return 'model-key';
        },
      });
      const refreshErrors: string[] = [];
      // Leases of 0.2 s, refreshed every 0.14 s.
      const secretRefresh = { ttlSeconds: 0.2, onError: (err: Error, port: string) => void refreshErrors.push(`${port}: ${err.message}`) };
      const waitForRefreshes = async (from: number): Promise<void> => {
        const deadline = Date.now() + 5_000;
        while (keyReads < from + 2) {
          assert.ok(Date.now() < deadline, 'the refresher never leased the key again');
          await new Promise((r) => setTimeout(r, 20));
        }
      };

      const session = await openWorkspace(dir, { fallbackRoot: repoRoot, env, secretRefresh });
      await waitForRefreshes(keyReads);
      await session.close();
      let atClose = keyReads;
      await new Promise((r) => setTimeout(r, 500));
      assert.equal(keyReads, atClose, 'the refresher still leases secrets for a closed workspace');

      // A connector whose code exports no definition fails the open after the kernel booted (its
      // manifest is read before the drivers load, its code only once the kernel runs): nothing keeps running.
      mkdirSync(join(dir, 'packs', 'broken', 'conn'), { recursive: true });
      writeFileSync(
        join(dir, 'packs', 'broken', 'pack.json'),
        JSON.stringify({ id: 'broken', version: '1.0.0', needsPorts: [], connectors: { broken: './conn/index.mjs' }, line: [] })
      );
      writeFileSync(
        join(dir, 'packs', 'broken', 'conn', 'manifest.json'),
        JSON.stringify({
          id: 'broken-connector',
          version: '1.0.0',
          requires: [],
          network: false,
          configSchema: { type: 'object', additionalProperties: false, properties: {} },
        })
      );
      writeFileSync(join(dir, 'packs', 'broken', 'conn', 'index.mjs'), 'export default {};\n');
      writeFileSync(
        join(dir, 'workspace.json'),
        JSON.stringify({
          level: 'review',
          profile: 'local',
          kits: KITS,
          grants: { systemStore: ['tenancy'] },
          packs: ['./packs/broken/pack.json'],
        })
      );
      const beforeOpen = keyReads;
      await assert.rejects(openWorkspace(dir, { fallbackRoot: repoRoot, env, secretRefresh }), /must default-export a ConnectorDefinition/);
      assert.ok(keyReads > beforeOpen, 'the drivers were loaded before the open failed');
      atClose = keyReads;
      await new Promise((r) => setTimeout(r, 500));
      assert.equal(keyReads, atClose, 'the refresher still leases secrets after a failed open');
      assert.deepEqual(refreshErrors, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
