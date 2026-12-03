import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { PLATFORM_LEVEL_POLICY } from '@neusym/contract-levels';
import {
  CODE_DOMAIN_FILE_DIGEST_MISMATCH,
  CODE_LOCK_SIGNATURE_INVALID,
  computeWorkspaceDigestLock,
  generateEd25519SigningKeyPair,
  openWorkspaceSession,
  signPackageDigestLock,
  type OpenWorkspaceSessionOptions,
  type PackageVerificationInput,
} from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');
// supply-chain is Enterprise: the open-source tree has none, so there the workspace loads without it
// and no connector is vetted.
const hasSupplyChain = existsSync(join(repoRoot, 'kits/safety/supply-chain/src'));

interface ConnectorItem {
  readonly name: string;
  readonly runtimeKeys: readonly string[];
}

/**
 * A workspace on the `test` profile with two kits from this repository (ontology, which takes the
 * workspace's domain.ontology, and supply-chain, which provides supply-chain@1, where the tree has it), a kit whose start
 * throws when its config says so, a driver on an extra port that counts how often it is closed, and a
 * pack with one connector.
 */
function workspaceFixture(kitConfigs: Record<string, Record<string, unknown>> = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'neusym-session-')));
  const pkg = (name: string, files: Record<string, string>, exportsMap: Record<string, string>) => {
    const pkgDir = join(dir, 'node_modules', ...name.split('/'));
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name, version: '1.0.0', type: 'module', exports: exportsMap }));
    for (const [file, text] of Object.entries(files)) writeFileSync(join(pkgDir, file), text);
  };
  const emptyConfig = { type: 'object', additionalProperties: false, properties: {} };
  pkg(
    '@test/driver-counter',
    {
      'driver.json': JSON.stringify({
        id: 'counter',
        version: '1.0.0',
        port: 'counter@1',
        profile: 'test',
        network: false,
        capabilities: [],
        requires: [],
        configSchema: emptyConfig,
        description: 'Counts how often it is closed.',
      }),
      'index.mjs':
        "import m from './driver.json' with { type: 'json' };\n" +
        'export default { manifest: m, create(env) { return { close() { env.runtime?.onClose?.(); } }; } };\n',
    },
    { '.': './index.mjs', './driver.json': './driver.json' }
  );
  pkg(
    '@test/kit-boom',
    {
      'kit.json': JSON.stringify({
        id: 'boom',
        version: '1.0.0',
        needs: { minLevel: 'review' },
        provides: [],
        requires: [],
        optional: [],
        owns: [],
        collections: [],
        runs: [],
        contributes: [],
        events: { publishes: [], listens: [] },
        configSchema: { type: 'object', additionalProperties: false, properties: { fail: { type: 'boolean', default: false } } },
      }),
      'index.mjs':
        "import m from './kit.json' with { type: 'json' };\n" +
        "export default { manifest: m, create(_handles, config) { return { start() { if (config.fail) throw Object.assign(new Error('boom at start'), { code: 'BOOM' }); } }; } };\n",
    },
    { '.': './index.mjs', './kit.json': './kit.json' }
  );
  const connDir = join(dir, 'packs', 'p', 'conn');
  mkdirSync(connDir, { recursive: true });
  writeFileSync(join(dir, 'packs', 'p', 'pack.json'), JSON.stringify({ id: 'p', version: '1.0.0', needsPorts: [], connectors: { echo: './conn/index.mjs' }, line: [] }));
  writeFileSync(join(connDir, 'manifest.json'), JSON.stringify({ id: 'echo', version: '1.0.0', requires: [], optional: [], network: false, configSchema: emptyConfig }));
  writeFileSync(
    join(connDir, 'index.mjs'),
    "import m from './manifest.json' with { type: 'json' };\n" +
      "export default { manifest: m, create: (_config, runtime) => [{ name: 'echo', runtimeKeys: Object.keys(runtime).sort() }] };\n"
  );
  writeFileSync(
    join(dir, 'workspace.json'),
    JSON.stringify({
      level: 'review',
      profile: 'test',
      kits: ['@neusym/kit-ontology', ...(hasSupplyChain ? ['@neusym/kit-supply-chain'] : []), '@test/kit-boom'],
      packs: ['./packs/p/pack.json'],
      domain: { ontology: { terms: [{ canonical: 'Invoice' }] } },
      bindingOverrides: { counter: { driver: '@test/driver-counter', config: {}, secrets: {} } },
      kitConfigs,
    })
  );
  let closes = 0;
  let seq = 0;
  const options = (more: Partial<OpenWorkspaceSessionOptions<ConnectorItem>> = {}): OpenWorkspaceSessionOptions<ConnectorItem> => ({
    workspaceDir: dir,
    fallbackDirs: [repoRoot],
    levelPolicy: PLATFORM_LEVEL_POLICY,
    // The review level's sockets (tasks@1, tools@1, ...) are not what this test is about.
    levelRules: [],
    clock: { nowMs: () => 1_767_225_600_000, nowIso: () => '2026-01-01T00:00:00.000Z' },
    ids: { next: (prefix = 'id') => `${prefix}_${++seq}` },
    env: {},
    extraPorts: ['counter'],
    runtimeOverrides: { counter: { onClose: () => closes++ } },
    ...more,
  });
  return {
    dir,
    options,
    closes: () => closes,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const codeOf = (err: unknown): unknown => (err as { code?: unknown }).code;

describe('openWorkspaceSession: one way for a host to open a workspace', () => {
  it('boots kits, packs, drivers and connectors, and closes each driver once however often it is closed', async () => {
    const fx = workspaceFixture();
    try {
      const vetted: PackageVerificationInput[] = [];
      let prepared = 0;
      const session = await openWorkspaceSession<ConnectorItem>(
        fx.options({
          connectorVerifier: (kernel) =>
            kernel.getPort('supply-chain@1') ? (pkg) => (vetted.push(pkg), { allowed: true }) : undefined,
          connectorRuntimeOverrides: { echo: { fixed: 1 } },
          createConnectorRuntimes: (kernel) => ({ echo: { level: kernel.plan.level } }),
          prepare: (s) => {
            prepared++;
            assert.equal(s.connectorItems.length, 1);
          },
        })
      );
      assert.equal(prepared, 1);
      // The workspace's domain section reached the kit that takes it.
      assert.deepEqual(session.kitConfigs.ontology, { terms: [{ canonical: 'Invoice' }] });
      // The connector was vetted through the booted kernel (supply-chain@1, where it is loaded) and got
      // its runtime values.
      assert.deepEqual(vetted.map((pkg) => `${pkg.kind}:${pkg.packageName}`), hasSupplyChain ? ['connector:echo'] : []);
      assert.deepEqual(session.connectorItems, [{ name: 'echo', runtimeKeys: ['fixed', 'level', 'workspaceDir'] }]);
      assert.ok(session.drivers.drivers.has('counter'));

      await Promise.all([session.close(), session.close()]);
      await session.close();
      assert.equal(fx.closes(), 1, 'the driver is closed once');
    } finally {
      fx.cleanup();
    }
  });

  it('a failed boot closes the drivers it was handed, once, and leaves nothing running', async () => {
    const fx = workspaceFixture({ boom: { fail: true } });
    try {
      let prepared = 0;
      await assert.rejects(
        openWorkspaceSession(fx.options({ prepare: () => void prepared++ })),
        (err: unknown) => codeOf(err) === 'BOOM'
      );
      assert.equal(fx.closes(), 1);
      assert.equal(prepared, 0);
    } finally {
      fx.cleanup();
    }
  });

  it('a failure after boot (a connector refused, or prepare throwing) closes the session once', async () => {
    const fx = workspaceFixture();
    try {
      await assert.rejects(
        openWorkspaceSession(fx.options({ connectorVerifier: () => () => ({ allowed: false, code: 'NOT_VETTED' }) })),
        (err: unknown) => codeOf(err) === 'NOT_VETTED'
      );
      assert.equal(fx.closes(), 1);
      await assert.rejects(
        openWorkspaceSession(
          fx.options({
            prepare: () => {
              throw Object.assign(new Error('seed failed'), { code: 'SEED_FAILED' });
            },
          })
        ),
        (err: unknown) => codeOf(err) === 'SEED_FAILED'
      );
      assert.equal(fx.closes(), 2);
    } finally {
      fx.cleanup();
    }
  });

  it('checks every package and domain file against the lock, and the lock against the trusted keys', async () => {
    const fx = workspaceFixture();
    try {
      const lock = computeWorkspaceDigestLock({ workspaceDir: fx.dir, levelPolicy: PLATFORM_LEVEL_POLICY, fallbackDirs: [repoRoot], extraPorts: ['counter'] });
      const lockPath = join(fx.dir, 'neusym.lock.json');
      const keys = generateEd25519SigningKeyPair('ops');
      writeFileSync(lockPath, JSON.stringify(signPackageDigestLock(lock, { privateKeyPem: keys.privateKeyPem, keyId: keys.keyId })));
      const trusted = { [keys.keyId]: keys.publicKeyPem };

      const session = await openWorkspaceSession(fx.options({ packageLockPath: lockPath, trustedPublicKeys: trusted }));
      assert.deepEqual(session.lock?.packages, lock.packages);
      await session.close();
      assert.equal(fx.closes(), 1);

      // The lock path and the trusted keys are read from env when the options leave them out.
      const unsigned = join(fx.dir, 'unsigned.lock.json');
      writeFileSync(unsigned, JSON.stringify(lock));
      await assert.rejects(
        openWorkspaceSession(fx.options({ env: { NEUSYM_PACKAGE_LOCK: unsigned, NEUSYM_TRUSTED_PUBKEYS: JSON.stringify(trusted) } })),
        (err: unknown) => codeOf(err) === CODE_LOCK_SIGNATURE_INVALID
      );

      // A workspace file changed after the lock was made is refused before any driver is built.
      writeFileSync(join(fx.dir, 'workspace.json'), JSON.stringify({ level: 'review', profile: 'test', kits: ['@test/kit-boom'] }));
      await assert.rejects(
        openWorkspaceSession(fx.options({ packageLockPath: lockPath, trustedPublicKeys: trusted })),
        (err: unknown) => codeOf(err) === CODE_DOMAIN_FILE_DIGEST_MISMATCH
      );
      assert.equal(fx.closes(), 1, 'no driver was built for the refused workspace');
    } finally {
      fx.cleanup();
    }
  });
});
