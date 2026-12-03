import assert from 'node:assert/strict';
import { createPrivateKey, sign as cryptoSign } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { computePackageDigest, generateEd25519SigningKeyPair } from '@neusym/loader';
import {
  canonicalKitRegistryPayload,
  runCli,
  type SignedKitRegistryIndex,
} from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');

describe('CLI Kit Scaffold/Verify/Registry DX & neusym migrate', () => {
  it('scaffolds and verifies a kit, verifies Ed25519-signed registry search/add with --isolate, and runs neusym migrate --dry-run / --apply', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'neusym-kit-dx-'));
    try {
      // 1. `neusym kit init runtime/custom-metrics --dir <tmpRoot>`
      const initRes = await runCli(['kit', 'init', 'runtime/custom-metrics', '--dir', tmpRoot], repoRoot);
      assert.equal(initRes.exitCode, 0);
      const initJson = JSON.parse(initRes.stdout) as { kitDir: string; packageName: string; id: string };
      assert.equal(initJson.packageName, '@neusym/kit-custom-metrics');
      assert.ok(existsSync(join(initJson.kitDir, 'kit.json')));
      assert.ok(existsSync(join(initJson.kitDir, 'src', 'index.ts')));

      // 2. `neusym kit verify <kitDir>` passes on clean scaffold and fails on forbidden direct kit->kit dependency
      const verifyClean = await runCli(['kit', 'verify', initJson.kitDir], repoRoot);
      assert.equal(verifyClean.exitCode, 0);
      assert.equal((JSON.parse(verifyClean.stdout) as { valid: boolean }).valid, true);

      const pkgPath = join(initJson.kitDir, 'package.json');
      const origPkg = readFileSync(pkgPath, 'utf8');
      const tamperedPkg = JSON.parse(origPkg) as { dependencies: Record<string, string> };
      tamperedPkg.dependencies['@neusym/kit-tasks'] = '0.1.0';
      writeFileSync(pkgPath, JSON.stringify(tamperedPkg, null, 2));
      const verifyBad = await runCli(['kit', 'verify', initJson.kitDir], repoRoot);
      assert.equal(verifyBad.exitCode, 1);
      writeFileSync(pkgPath, origPkg);

      // 3. Signed `registry-index.json` + `neusym kit search` + `neusym kit add --isolate`
      // The workspace installs the kit (built: a runnable entry); the index lists its digest.
      const wsDir = join(tmpRoot, 'ws');
      const installedKit = join(wsDir, 'node_modules', '@neusym', 'kit-custom-metrics');
      cpSync(initJson.kitDir, installedKit, { recursive: true });
      mkdirSync(join(installedKit, 'dist', 'src'), { recursive: true });
      writeFileSync(join(installedKit, 'dist', 'src', 'index.js'), 'export default {};\n');
      const installedDigest = computePackageDigest(installedKit, join(installedKit, 'dist', 'src', 'index.js'));
      const kp = generateEd25519SigningKeyPair('official-reg-2026');
      const unsignedIndex: Omit<SignedKitRegistryIndex, 'signature'> = {
        format: 'neusym-kit-registry-v1',
        entries: [
          {
            name: '@neusym/kit-custom-metrics',
            version: '0.1.0',
            section: 'runtime',
            description: 'Custom runtime metrics collector kit',
            provides: [],
            minLevel: 'review',
            digestSha256: installedDigest,
          },
        ],
      };
      const sigBase64 = cryptoSign(
        null,
        Buffer.from(canonicalKitRegistryPayload(unsignedIndex), 'utf8'),
        createPrivateKey(kp.privateKeyPem)
      ).toString('base64');
      const signedIndex: SignedKitRegistryIndex = {
        ...unsignedIndex,
        signature: {
          keyId: kp.keyId,
          algorithm: 'ed25519',
          valueBase64: sigBase64,
        },
      };
      const regFile = join(tmpRoot, 'registry-index.json');
      writeFileSync(regFile, JSON.stringify(signedIndex, null, 2));

      const envWithKeys = {
        NEUSYM_TRUSTED_PUBKEYS: JSON.stringify({ [kp.keyId]: kp.publicKeyPem }),
      };

      const searchRes = await runCli(
        ['kit', 'search', 'metrics', '--registry', regFile],
        repoRoot,
        { env: envWithKeys }
      );
      assert.equal(searchRes.exitCode, 0);
      assert.equal((JSON.parse(searchRes.stdout) as { count: number }).count, 1);

      writeFileSync(
        join(wsDir, 'workspace.json'),
        JSON.stringify(
          {
            level: 'review',
            profile: 'local',
            kits: ['@neusym/kit-tasks@0.1.0'],
          },
          null,
          2
        )
      );

      const addRes = await runCli(
        ['kit', 'add', '@neusym/kit-custom-metrics', wsDir, '--registry', regFile, '--isolate'],
        repoRoot,
        { env: envWithKeys }
      );
      assert.equal(addRes.exitCode, 0);
      const updatedWs = JSON.parse(readFileSync(join(wsDir, 'workspace.json'), 'utf8')) as {
        kits: string[];
        isolation?: Record<string, string>;
      };
      assert.ok(updatedWs.kits.includes('@neusym/kit-custom-metrics@0.1.0'));
      assert.equal(updatedWs.isolation?.['custom-metrics'], 'worker');

      // Tampering with registry index must fail signature verification!
      const tamperedReg: SignedKitRegistryIndex = {
        ...signedIndex,
        entries: [{ ...signedIndex.entries[0]!, description: 'Tampered description' }],
      };
      const tamperedRegFile = join(tmpRoot, 'tampered-registry.json');
      writeFileSync(tamperedRegFile, JSON.stringify(tamperedReg, null, 2));
      await assert.rejects(
        runCli(['kit', 'search', 'tampered', '--registry', tamperedRegFile], repoRoot, { env: envWithKeys }),
        (err: unknown) => (err as { code?: unknown }).code === 'REGISTRY_SIGNATURE_INVALID'
      );

      // 4. `neusym migrate <migWsDir> --dry-run` vs `--apply` on a SQLite-backed `local` workspace
      const migWsDir = join(tmpRoot, 'mig-ws');
      const localKitDir = join(migWsDir, 'node_modules', '@acme', 'kit-schema-demo');
      mkdirSync(join(localKitDir, 'dist'), { recursive: true });

      const kitManifest = {
        id: 'schema-demo',
        version: '0.2.0',
        dataSchemaVersion: 2,
        needs: { minLevel: 'review' },
        provides: [],
        requires: [],
        optional: [],
        owns: ['demo_record'],
        collections: [{ name: 'demo_records', indexes: [] }],
        runs: [],
        contributes: [],
        events: { publishes: [], listens: [] },
        configSchema: { type: 'object', additionalProperties: false, properties: {} },
      };
      writeFileSync(join(localKitDir, 'kit.json'), JSON.stringify(kitManifest, null, 2));
      writeFileSync(
        join(localKitDir, 'package.json'),
        JSON.stringify(
          {
            name: '@acme/kit-schema-demo',
            version: '0.2.0',
            type: 'module',
            exports: { '.': './dist/index.js', './kit.json': './kit.json' },
          },
          null,
          2
        )
      );
      writeFileSync(
        join(localKitDir, 'dist', 'index.js'),
        `import { readFileSync } from 'node:fs';
const manifest = JSON.parse(readFileSync(new URL('../kit.json', import.meta.url), 'utf8'));
export default {
  manifest,
  migrations: [
    {
      fromVersion: 1,
      toVersion: 2,
      description: 'Seed initial v2 marker record',
      async migrate(store, ctx) {
        await store.commit({
          writes: [{ kind: 'put', collection: 'demo_records', id: 'migrated-v2', data: { tenantId: ctx.tenantId, v: 2 } }],
        });
      },
    },
  ],
  create: () => ({}),
};
`
      );
      writeFileSync(
        join(migWsDir, 'workspace.json'),
        JSON.stringify(
          {
            level: 'review',
            profile: 'local',
            kits: [
              '@neusym/kit-tasks@0.1.0',
              '@neusym/kit-tool-gateway@0.1.0',
              '@neusym/kit-secrets@0.1.0',
              '@neusym/kit-budget@0.1.0',
              '@neusym/kit-tenancy@0.1.0',
              '@neusym/kit-injection-guard@0.1.0',
              '@acme/kit-schema-demo@0.2.0',
            ],
            grants: { systemStore: ['tenancy'] },
          },
          null,
          2
        )
      );

      const dryRes = await runCli(['migrate', migWsDir, '--dry-run', '--tenant', 't-cli'], repoRoot);
      assert.equal(dryRes.exitCode, 0);
      const dryJson = JSON.parse(dryRes.stdout) as {
        dryRun: boolean;
        migrations: Array<{ kitId: string; fromVersion: number; targetVersion: number; applied: boolean; steps: unknown[] }>;
      };
      assert.equal(dryJson.dryRun, true);
      const dryDemo = dryJson.migrations.find((m) => m.kitId === 'schema-demo');
      assert.equal(dryDemo?.applied, false);
      assert.equal(dryDemo?.steps.length, 1);

      // Because `--dry-run` did not commit, `--apply` still sees `fromVersion: 1` and applies `1 -> 2`!
      const applyRes = await runCli(['migrate', migWsDir, '--apply', '--tenant', 't-cli'], repoRoot);
      assert.equal(applyRes.exitCode, 0);
      const applyJson = JSON.parse(applyRes.stdout) as {
        dryRun: boolean;
        migrations: Array<{ kitId: string; fromVersion: number; targetVersion: number; applied: boolean; steps: unknown[] }>;
      };
      assert.equal(applyJson.dryRun, false);
      const applyDemo = applyJson.migrations.find((m) => m.kitId === 'schema-demo');
      assert.equal(applyDemo?.applied, true);
      assert.equal(applyDemo?.steps.length, 1);

      // Re-running `--dry-run` after `--apply` reports `fromVersion: 2, steps: []`!
      const postDryRes = await runCli(['migrate', migWsDir, '--dry-run', '--tenant', 't-cli'], repoRoot);
      const postDryJson = JSON.parse(postDryRes.stdout) as {
        migrations: Array<{ kitId: string; fromVersion: number; targetVersion: number; steps: unknown[] }>;
      };
      const postDemo = postDryJson.migrations.find((m) => m.kitId === 'schema-demo');
      assert.equal(postDemo?.fromVersion, 2);
      assert.equal(postDemo?.steps.length, 0);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
