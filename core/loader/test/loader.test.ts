import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import {
  assertSpecVersion,
  CODE_PACKAGE_DIGEST_MISMATCH,
  CODE_PACKAGE_CONTRACT_MISMATCH,
  CODE_PACKAGE_ENTRY_OUTSIDE,
  CODE_PACKAGE_MANIFEST_MISMATCH,
  CODE_PACKAGE_NOT_IN_LOCK,
  CODE_PACKAGE_SYMLINK_FORBIDDEN,
  composePackageVerifiers,
  computePackageDigest,
  computeWorkspaceDigestLock,
  createDigestLockVerifier,
  instantiateDriversFromProfile,
  loadConnectorDefinition,
  loadDriverDefinition,
  loadDriversFromProfile,
  loadKitDefinition,
  loadKitManifestByPackage,
  loadProfileBySpec,
  loadWorkspaceContracts,
  loadWorkspacePackConnectors,
  loadWorkspacePackManifests,
  libDependencies,
  mergeProfileBinding,
  parsePackageSpec,
  planWorkspacePacks,
  selectNeededDriverPorts,
  versionSatisfies,
  workspacePackPorts,
  type PackageVerificationInput,
} from '../src/index.js';
import type { DriverDefinition } from '@neusym/sdk';
import { PLATFORM_LEVEL_POLICY } from '@neusym/contract-levels';

const repoRoot = resolve(import.meta.dirname, '../../../..');

describe('package specs and versions (loader)', () => {
  it('splits scoped and unscoped specs into name and requested version', () => {
    assert.deepEqual(parsePackageSpec('@neusym/kit-intake@0.1.0'), { name: '@neusym/kit-intake', version: '0.1.0' });
    assert.deepEqual(parsePackageSpec('@acme/custom-kit@^1.0.0'), { name: '@acme/custom-kit', version: '^1.0.0' });
    assert.deepEqual(parsePackageSpec('@neusym/kit-intake'), { name: '@neusym/kit-intake' });
    assert.deepEqual(parsePackageSpec('my-kit@~2.3.0'), { name: 'my-kit', version: '~2.3.0' });
    assert.deepEqual(parsePackageSpec('my-kit'), { name: 'my-kit' });
  });

  it('matches exact, caret, tilde and wildcard ranges, and refuses range syntax it does not know', () => {
    assert.equal(versionSatisfies('0.1.0', '0.1.0'), true);
    assert.equal(versionSatisfies('0.1.1', '0.1.0'), false);
    assert.equal(versionSatisfies('1.4.2', '^1.2.0'), true);
    assert.equal(versionSatisfies('2.0.0', '^1.2.0'), false);
    assert.equal(versionSatisfies('1.1.9', '^1.2.0'), false);
    assert.equal(versionSatisfies('0.1.5', '^0.1.0'), true);
    assert.equal(versionSatisfies('0.2.0', '^0.1.0'), false);
    assert.equal(versionSatisfies('0.0.4', '^0.0.3'), false);
    assert.equal(versionSatisfies('1.2.9', '~1.2.3'), true);
    assert.equal(versionSatisfies('1.3.0', '~1.2.3'), false);
    assert.equal(versionSatisfies('1.0.0-beta.1', '^1.0.0'), false);
    assert.equal(versionSatisfies('1.0.0-beta.1', '1.0.0-beta.1'), true);
    assert.equal(versionSatisfies('9.9.9', '*'), true);
    assert.throws(() => versionSatisfies('1.0.0', '>=1.0.0 <2.0.0'), /Unsupported version range/);
  });

  it('throws when the installed version does not satisfy the spec', () => {
    assert.doesNotThrow(() => assertSpecVersion('@neusym/kit-intake@0.1.0', '0.1.0', 'Kit'));
    assert.doesNotThrow(() => assertSpecVersion('@neusym/kit-intake', '7.0.0', 'Kit'));
    assert.throws(
      () => assertSpecVersion('@neusym/kit-intake@99.0.0', '0.1.0', 'Kit'),
      /Kit package "@neusym\/kit-intake" is version 0\.1\.0, but the workspace asks for "99\.0\.0"/
    );
  });

  it('checks kit and profile package versions before importing mismatched module code', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-loader-ver-'));
    try {
      const kitDir = join(dir, 'node_modules', '@acme', 'kit-boom');
      mkdirSync(kitDir, { recursive: true });
      writeFileSync(
        join(kitDir, 'package.json'),
        JSON.stringify({
          name: '@acme/kit-boom',
          version: '0.1.0',
          type: 'module',
          exports: { '.': './index.js', './kit.json': './kit.json' },
        })
      );
      writeFileSync(join(kitDir, 'kit.json'), JSON.stringify({ id: 'boom', version: '0.1.0' }));
      writeFileSync(join(kitDir, 'index.js'), 'throw new Error("SHOULD_NOT_EXECUTE_MISMATCHED_VERSION");\n');

      await assert.rejects(
        () => loadKitDefinition('@acme/kit-boom@99.0.0', dir),
        /Kit package "@acme\/kit-boom" is version 0\.1\.0, but the workspace asks for "99\.0\.0"/
      );

      const profDir = join(dir, 'node_modules', '@acme', 'profile-custom');
      mkdirSync(profDir, { recursive: true });
      writeFileSync(
        join(profDir, 'package.json'),
        JSON.stringify({
          name: '@acme/profile-custom',
          version: '0.1.0',
          exports: { '.': './profile.json' },
        })
      );
      writeFileSync(
        join(profDir, 'profile.json'),
        JSON.stringify({ id: 'test', version: '0.1.0', description: 'custom', bindings: {} })
      );

      assert.equal(loadProfileBySpec('@acme/profile-custom@0.1.0', dir).version, '0.1.0');
      assert.throws(
        () => loadProfileBySpec('@acme/profile-custom@99.0.0', dir),
        /Profile package "@acme\/profile-custom" is version 0\.1\.0, but the workspace asks for "99\.0\.0"/
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('loads kit manifests and profiles by package name', () => {
    const profile = loadProfileBySpec('test', repoRoot);
    const localProfile = loadProfileBySpec('local', repoRoot);
    const intake = loadKitManifestByPackage('@neusym/kit-intake@0.1.0', repoRoot);
    const scheduler = loadKitManifestByPackage('@neusym/kit-scheduler', repoRoot);
    assert.equal(profile.id, 'test');
    assert.equal(localProfile.id, 'local');
    if (existsSync(join(repoRoot, 'profiles-ee', 'self-host.profile.json'))) {
      const selfHost = loadProfileBySpec('self-host', repoRoot);
      assert.equal(selfHost.id, 'self-host');
    }
    assert.equal(intake.id, 'intake');
    assert.equal(intake.needs.minLevel, 'review');
    assert.ok(intake.provides.includes('intake@1'));
    assert.deepEqual(scheduler.provides, ['scheduler@1', 'timers@1']);
    assert.ok(scheduler.requires.includes('queue@1'));
  });

  it("reads a workspace's contracts from the contract packages its kits and drivers depend on", async () => {
    const contracts = await loadWorkspaceContracts({
      kitSpecs: ['@neusym/kit-tenancy', '@neusym/kit-tasks'],
      driverSpecs: ['@neusym/driver-store-memory'],
      fromDir: repoRoot,
    });
    // tenancy contributes to action.authorize, so it depends on the tools contract that owns it
    assert.ok(contracts.points.has('action.authorize'));
    assert.ok(contracts.events.has('task.changed'));
    assert.equal(contracts.portContracts.get('dlp@1')?.audience, 'host');
    // A port contract's rules come from its own package code
    assert.deepEqual(contracts.portContracts.get('store@1')?.rules?.map((r) => r.id), ['Z9']);
  });

  it('drops base driver config and secrets when bindingOverrides swaps to a different driver', () => {
    const base = {
      driver: '@neusym/driver-model-openai-compat',
      config: { baseUrl: 'http://127.0.0.1:11434/v1', defaultModel: 'local-default' },
      secrets: { apiKey: 'vault?:MODEL_API_KEY' },
    };
    const sameDriver = mergeProfileBinding(base, { config: { defaultModel: 'custom' } });
    assert.deepEqual(sameDriver.config, { baseUrl: 'http://127.0.0.1:11434/v1', defaultModel: 'custom' });
    assert.deepEqual(sameDriver.secrets, { apiKey: 'vault?:MODEL_API_KEY' });

    const swapped = mergeProfileBinding(base, { driver: '@neusym/driver-model-scripted' });
    assert.equal(swapped.driver, '@neusym/driver-model-scripted');
    assert.deepEqual(swapped.config, {});
    assert.deepEqual(swapped.secrets, {});
  });

  it('loads telemetry on demand: when spans are asked for explicitly, not by default or when off', () => {
    const select = (observe?: { spans?: 'off' | 'stages' }) =>
      [
        ...selectNeededDriverPorts({
          profile: {
            id: 'p',
            bindings: {
              store: { driver: '@neusym/driver-store-memory' },
              bus: { driver: '@neusym/driver-bus-inproc' },
              telemetry: { driver: '@neusym/driver-telemetry-jsonl' },
            },
          } as never,
          level: 'review',
          levelPolicy: { review: { ports: [] }, draft: { ports: [] }, execute: { ports: [] }, commit: { ports: [] } } as never,
          kits: [],
          getDriverManifest: (port) => ({ id: port, port: `${port}@1`, requires: [], capabilities: [] }) as never,
          ...(observe !== undefined ? { observe: observe as never } : {}),
        }).keys(),
      ].sort();
    assert.ok(!select().some((p) => p.startsWith('telemetry')), 'no observe block and no kit need: not loaded');
    assert.ok(select({ spans: 'stages' }).some((p) => p.startsWith('telemetry')));
    assert.ok(!select({ spans: 'off' }).some((p) => p.startsWith('telemetry')), 'spans off: no telemetry driver');
  });

  it('loads a bound driver only for a request of its major, or one that names none', () => {
    const select = (kitPorts: { requires?: string[]; optional?: string[] }, extraPorts?: string[], driverRequires: string[] = []) =>
      [
        ...selectNeededDriverPorts({
          profile: {
            id: 'p',
            bindings: {
              store: { driver: 'store' },
              bus: { driver: 'bus' },
              model: { driver: 'model' },
              queue: { driver: 'queue' },
            },
          } as never,
          level: 'review',
          levelPolicy: { review: { ports: [] }, draft: { ports: [] }, execute: { ports: [] }, commit: { ports: [] } } as never,
          kits: [{ requires: [], optional: [], needs: { minLevel: 'review' }, ...kitPorts } as never],
          getDriverManifest: (port) =>
            ({ id: port, port: `${port}@1`, requires: port === 'queue' ? driverRequires : [], capabilities: [] }) as never,
          ...(extraPorts !== undefined ? { extraPorts } : {}),
        }).keys(),
      ].sort();
    assert.deepEqual(select({ requires: ['model@1'] }), ['bus', 'model', 'store']);
    assert.deepEqual(select({ optional: ['model@2'] }), ['bus', 'store'], 'model@1 serves no request for model@2');
    assert.deepEqual(select({ optional: ['model@2'] }, ['model']), ['bus', 'model', 'store'], 'an unversioned extra port takes any major');
    assert.deepEqual(
      select({ optional: ['model@2'], requires: ['queue@1'] }, undefined, ['model@1']),
      ['bus', 'model', 'queue', 'store'],
      "a driver's dependency on model@1 still loads it"
    );
  });

  it("loads the driver ports a workspace's packs and their connectors ask for, as it does for kits", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-loader-pack-ports-'));
    try {
      mkdirSync(join(dir, 'packs', 'archive', 'conn'), { recursive: true });
      writeFileSync(
        join(dir, 'packs', 'archive', 'pack.json'),
        JSON.stringify({ id: 'archive', version: '1.0.0', needsPorts: ['tools@1', 'model@1'], connectors: { store: './conn/index.mjs' }, line: [] })
      );
      writeFileSync(
        join(dir, 'packs', 'archive', 'conn', 'manifest.json'),
        JSON.stringify({
          id: 'archive-store',
          version: '1.0.0',
          requires: ['blobs@1'],
          optional: ['search-index@1'],
          network: false,
          configSchema: { type: 'object', additionalProperties: false, properties: {} },
        })
      );
      writeFileSync(join(dir, 'packs', 'archive', 'conn', 'index.mjs'), 'export default {};\n');
      const packs = loadWorkspacePackManifests(dir, ['./packs/archive/pack.json']);
      const packPorts = workspacePackPorts(dir, packs);
      assert.deepEqual([...packPorts].sort(), ['blobs@1', 'model@1', 'search-index@1', 'tools@1']);

      const select = (ports?: readonly string[]) =>
        [
          ...selectNeededDriverPorts({
            profile: {
              id: 'p',
              bindings: {
                store: { driver: 'store' },
                bus: { driver: 'bus' },
                blobs: { driver: 'blobs' },
                model: { driver: 'model' },
                'search-index': { driver: 'search-index' },
              },
            } as never,
            level: 'review',
            levelPolicy: { review: { ports: [] }, draft: { ports: [] }, execute: { ports: [] }, commit: { ports: [] } } as never,
            kits: [],
            getDriverManifest: (port) => ({ id: port, port: `${port}@1`, requires: [], capabilities: [] }) as never,
            ...(ports !== undefined ? { packPorts: ports } : {}),
          }).keys(),
        ].sort();
      assert.deepEqual(select(), ['bus', 'store'], 'no kit asks for them');
      assert.deepEqual(select(packPorts), ['blobs', 'bus', 'model', 'search-index', 'store']);

      // A host that hands the loader its packs gets those drivers booted.
      const loaded = await loadDriversFromProfile({
        profile: loadProfileBySpec('test', repoRoot),
        level: 'review',
        levelPolicy: PLATFORM_LEVEL_POLICY,
        kits: [],
        packs,
        fromDir: repoRoot,
        clock,
        ids,
      });
      try {
        assert.ok(loaded.drivers.has('blobs'), 'the connector\'s blobs@1 driver is loaded');
      } finally {
        await loaded.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('validates pack connectors and connectorConfigs at plan and boot, and resolves nested runner paths', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-loader-packs-'));
    try {
      const connDir = join(dir, 'connectors', 'conn-a');
      mkdirSync(join(connDir, 'src'), { recursive: true });
      writeFileSync(
        join(connDir, 'manifest.json'),
        JSON.stringify({
          id: 'conn-a',
          version: '0.1.0',
          requires: ['tools@1'],
          optional: [],
          network: false,
          configSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              simulateStale: { type: 'boolean', default: false },
              label: { type: 'string', default: 'default-label' },
            },
          },
        })
      );
      writeFileSync(
        join(connDir, 'src', 'index.js'),
        `import manifest from '../manifest.json' with { type: 'json' };
export default {
  manifest,
  create(config, runtime) {
    return [{ name: 'conn_probe', config, workspaceDir: runtime?.workspaceDir }];
  },
};
`
      );
      writeFileSync(
        join(dir, 'pack.json'),
        JSON.stringify({
          id: 'pack-a',
          version: '0.1.0',
          minLevel: 'review',
          needsPorts: ['tools@1'],
          connectors: { a: './connectors/conn-a/src/index.js' },
          line: ['check'],
        })
      );
      writeFileSync(
        join(dir, 'pack-dup.json'),
        JSON.stringify({
          id: 'pack-dup',
          version: '0.1.0',
          minLevel: 'review',
          needsPorts: ['tools@1'],
          connectors: { a: './connectors/conn-a/src/index.js' },
          line: ['check'],
        })
      );

      const ports = new Set(['tools@1']);
      const planned = planWorkspacePacks({
        workspaceDir: dir,
        level: 'review',
        portProviders: ports,
        packs: ['./pack.json'],
        connectorConfigs: { 'conn-a': { simulateStale: true } },
      });
      assert.equal(planned.connectors.length, 1);
      assert.deepEqual(planned.connectors[0]?.config, { simulateStale: true, label: 'default-label' });

      const items = await loadWorkspacePackConnectors<{ name: string; config: unknown; workspaceDir: string }>({
        workspaceDir: dir,
        level: 'review',
        portProviders: ports,
        packs: ['./pack.json'],
        connectorConfigs: { 'conn-a': { simulateStale: true } },
      });
      assert.equal(items.length, 1);
      assert.deepEqual(items[0]?.config, { simulateStale: true, label: 'default-label' });
      assert.equal(items[0]?.workspaceDir, resolve(dir));

      assert.throws(
        () =>
          planWorkspacePacks({
            workspaceDir: dir,
            level: 'review',
            portProviders: ports,
            packs: ['./pack.json'],
            connectorConfigs: { 'missing-conn': {} },
          }),
        /Config supplied for connector "missing-conn"/
      );

      assert.throws(
        () =>
          planWorkspacePacks({
            workspaceDir: dir,
            level: 'review',
            portProviders: ports,
            packs: ['./pack.json'],
            connectorConfigs: { 'conn-a': { unknownKey: 1 } },
          }),
        /unknown config key/i
      );

      assert.throws(
        () =>
          planWorkspacePacks({
            workspaceDir: dir,
            level: 'review',
            portProviders: ports,
            packs: ['./pack.json', './pack-dup.json'],
          }),
        /Duplicate connector id "conn-a"/
      );

      // The paths a driver's configSchema marks (x-resolvePath, x-resolvePathArray) resolve against the
      // workspace, at any depth, without mutating the input; an unmarked string stays as it is.
      let capturedConfig: Record<string, unknown> | undefined;
      const fakeRunnerDef: DriverDefinition = {
        manifest: {
          id: 'fake-runner',
          version: '0.1.0',
          port: 'runner@1',
          profile: 'test',
          network: false,
          capabilities: [],
          requires: [],
          description: 'fake',
          configSchema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              allowedMountRoots: { type: 'array', 'x-resolvePathArray': true, items: { type: 'string' } },
              path: { type: 'string', 'x-resolvePath': true },
              label: { type: 'string' },
              workspaces: {
                type: 'object',
                additionalProperties: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['baseDir'],
                  properties: {
                    baseDir: { type: 'string', 'x-resolvePath': true },
                    mounts: {
                      type: 'array',
                      items: {
                        type: 'object',
                        additionalProperties: false,
                        required: ['hostPath', 'target'],
                        properties: { hostPath: { type: 'string', 'x-resolvePath': true }, target: { type: 'string' } },
                      },
                    },
                  },
                },
              },
            },
          } as DriverDefinition['manifest']['configSchema'],
        },
        create(_env, cfg) {
          capturedConfig = cfg;
          return {};
        },
      };
      const rawWsConfig = {
        allowedMountRoots: ['./roots'],
        path: ':memory:',
        label: './not-a-path',
        workspaces: {
          app: {
            baseDir: './repos/app',
            mounts: [{ hostPath: './cache/npm', target: '/cache/npm' }],
          },
        },
      };
      const loaded = await instantiateDriversFromProfile({
        profile: {
          id: 'test',
          version: '0.1.0',
          description: 'test',
          bindings: { runner: { driver: 'fake-runner', config: {}, secrets: {} } },
        },
        definitions: new Map([['runner', fakeRunnerDef]]),
        bindingOverrides: { runner: { config: rawWsConfig } },
        baseDir: dir,
        clock: { nowMs: () => 0, nowIso: () => '1970-01-01T00:00:00.000Z' },
        ids: { next: (p = 'id') => `${p}_1` },
      });
      try {
        assert.deepEqual(capturedConfig, {
          allowedMountRoots: [resolve(dir, 'roots')],
          path: ':memory:',
          label: './not-a-path',
          workspaces: {
            app: {
              baseDir: resolve(dir, 'repos/app'),
              mounts: [{ hostPath: resolve(dir, 'cache/npm'), target: '/cache/npm' }],
            },
          },
        });
        assert.equal(rawWsConfig.allowedMountRoots[0], './roots');
        assert.equal(rawWsConfig.workspaces.app.baseDir, './repos/app');
      } finally {
        await loaded.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const fakeDriver = (
    id: string,
    port: string,
    create: DriverDefinition['create'],
    configSchema: DriverDefinition['manifest']['configSchema'] = { type: 'object', additionalProperties: false, properties: {} }
  ): DriverDefinition => ({
    manifest: { id, version: '0.1.0', port, profile: 'test', network: false, capabilities: [], requires: [], description: id, configSchema },
    create,
  });
  const clock = { nowMs: () => 0, nowIso: () => '1970-01-01T00:00:00.000Z' };
  const ids = { next: (p = 'id') => `${p}_1` };

  it('review #28: exact versions ignore build metadata', () => {
    assert.equal(versionSatisfies('1.2.3+build.5', '1.2.3'), true);
    assert.equal(versionSatisfies('1.2.3', '1.2.3+build.9'), true);
    assert.equal(versionSatisfies('1.2.3-rc.1+b', '1.2.3-rc.1'), true);
    assert.equal(versionSatisfies('1.2.4+build.5', '1.2.3'), false);
    assert.equal(versionSatisfies('1.2.3-rc.1', '1.2.3'), false);
  });

  it('review #22: stop() closes every driver even when one fails, and reports the failure', async () => {
    const closed: string[] = [];
    const loaded = await instantiateDriversFromProfile({
      profile: {
        id: 'test',
        version: '0.1.0',
        description: 'test',
        bindings: {
          store: { driver: 'fake-store', config: {}, secrets: {} },
          telemetry: { driver: 'bad-telemetry', config: {}, secrets: {} },
        },
      },
      definitions: new Map([
        ['store', fakeDriver('fake-store', 'store@1', () => ({ close: async () => void closed.push('store') }))],
        [
          'telemetry',
          fakeDriver('bad-telemetry', 'telemetry@1', () => ({
            flush: async () => {
              throw new Error('flush failed');
            },
            close: async () => {
              closed.push('telemetry');
              throw new Error('close failed');
            },
          })),
        ],
      ]),
      clock,
      ids,
    });
    await assert.rejects(loaded.stop(), (err: unknown) => err instanceof AggregateError && err.errors.length === 2);
    assert.deepEqual([...closed].sort(), ['store', 'telemetry']);
  });

  it('keeps drivers\' vault secrets alive: renews what it can, hands rotated values over, reports a driver that cannot take them', async () => {
    const vaultSchema = { type: 'object' as const, additionalProperties: false, properties: {} };
    const versions: Record<string, number> = { MODEL_API_KEY: 1, TELEMETRY_KEY: 1, DB_PASSWORD: 1 };
    const calls: string[] = [];
    const revoked: string[] = [];
    let seq = 0;
    const leaseOf = (key: string, ttlSeconds: number) => ({
      leaseId: `lease-${key}-${++seq}`,
      key,
      value: `${key}-v${versions[key]}`,
      expiresAtMs: clock.nowMs() + ttlSeconds * 1000,
    });
    const rotatingVault = fakeDriver('rotating-vault', 'vault@1', () => ({
      lease: async (key: string, ttlSeconds: number) => {
        calls.push(`lease ${key}`);
        return leaseOf(key, ttlSeconds);
      },
      // Only the dynamic credential is renewable; the KV keys are read again.
      renew: async (leaseId: string, ttlSeconds: number) => {
        calls.push(`renew ${leaseId.split('-')[1]}`);
        if (!leaseId.startsWith('lease-DB_PASSWORD-')) throw Object.assign(new Error('kv'), { code: 'VAULT_LEASE_NOT_RENEWABLE' });
        return { leaseId, key: 'DB_PASSWORD', value: `DB_PASSWORD-v${versions.DB_PASSWORD}`, expiresAtMs: clock.nowMs() + ttlSeconds * 1000 };
      },
      revoke: async (leaseId: string) => void revoked.push(leaseId),
      redact: (t: string) => t,
    }), vaultSchema);
    const updates: Record<string, string>[] = [];
    const model = fakeDriver('fake-model', 'model@1', () => ({ updateSecrets: (secrets: Record<string, string>) => void updates.push({ ...secrets }) }));
    const telemetry = fakeDriver('fake-telemetry', 'telemetry@1', () => ({}));
    const errors: string[] = [];
    const loaded = await instantiateDriversFromProfile({
      profile: {
        id: 'test',
        version: '0.1.0',
        description: 'test',
        bindings: {
          vault: { driver: 'rotating-vault', config: {}, secrets: {} },
          model: { driver: 'fake-model', config: {}, secrets: { apiKey: 'vault:MODEL_API_KEY', dbPassword: 'vault:DB_PASSWORD', region: 'eu' } },
          telemetry: { driver: 'fake-telemetry', config: {}, secrets: { key: 'vault:TELEMETRY_KEY' } },
        },
      },
      definitions: new Map([
        ['vault', rotatingVault],
        ['model', model],
        ['telemetry', telemetry],
      ]),
      clock,
      ids,
      // Leases of 0.2 s refreshed after 0.14 s, so the test sees several rounds.
      secretRefresh: { ttlSeconds: 0.2, onError: (err, port) => void errors.push(`${port}: ${err.message}`) },
    });
    try {
      const until = async (condition: () => boolean, label: string) => {
        for (let waited = 0; !condition(); waited += 20) {
          if (waited > 3_000) throw new Error(`timed out waiting for ${label}`);
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      };
      await until(() => calls.filter((c) => c === 'renew DB_PASSWORD').length >= 2, 'two renewals');
      assert.deepEqual(updates, [], 'nothing changed, nothing handed over');

      versions.MODEL_API_KEY = 2;
      await until(() => updates.length >= 1, 'the rotated key handed over');
      assert.deepEqual(updates[0], { apiKey: 'MODEL_API_KEY-v2', dbPassword: 'DB_PASSWORD-v1', region: 'eu' });
      assert.ok(revoked.some((id) => id.startsWith('lease-MODEL_API_KEY-')), 'the replaced lease is revoked');

      versions.TELEMETRY_KEY = 2;
      await until(() => errors.length >= 1, 'the report for a driver without updateSecrets');
      assert.match(errors[0]!, /^telemetry: driver "fake-telemetry" was given new values for key but has no updateSecrets hook/);
    } finally {
      await loaded.stop();
    }
    const after = calls.length;
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(calls.length, after, 'stop() ends the refreshing');
  });

  it('stopSecretRefresh() ends the refreshing and leaves the drivers open; stop() closes each driver once', async () => {
    let leases = 0;
    const closed: string[] = [];
    const vault = fakeDriver('counting-vault', 'vault@1', () => ({
      lease: async (key: string, ttlSeconds: number) => ({
        leaseId: `lease-${++leases}`,
        value: `${key}-value`,
        expiresAtMs: clock.nowMs() + ttlSeconds * 1000,
      }),
      close: async () => void closed.push('vault'),
    }));
    const model = fakeDriver('fake-model', 'model@1', () => ({
      updateSecrets: () => undefined,
      close: async () => {
        // A driver whose close must not run twice (as SQLite's).
        if (closed.includes('model')) throw new Error('closed twice');
        closed.push('model');
      },
    }));
    const loaded = await instantiateDriversFromProfile({
      profile: {
        id: 'test',
        version: '0.1.0',
        description: 'test',
        bindings: {
          vault: { driver: 'counting-vault', config: {}, secrets: {} },
          model: { driver: 'fake-model', config: {}, secrets: { apiKey: 'vault:MODEL_API_KEY' } },
        },
      },
      definitions: new Map([
        ['vault', vault],
        ['model', model],
      ]),
      clock,
      ids,
      secretRefresh: { ttlSeconds: 0.1 },
    });
    for (let waited = 0; leases < 3; waited += 20) {
      assert.ok(waited < 3_000, 'the refresher never leased again');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await loaded.stopSecretRefresh();
    await loaded.stopSecretRefresh();
    const atStop = leases;
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(leases, atStop, 'no lease after stopSecretRefresh()');
    assert.deepEqual(closed, [], 'the drivers stay open');

    await Promise.all([loaded.stop(), loaded.stop()]);
    await loaded.stop();
    assert.deepEqual(closed, ['model', 'vault'], 'each driver closed once, in reverse dependency order');
  });

  it("review #23/#27: vault failures that are not a missing key fail boot, as does the vault's own missing secret", async () => {
    const vaultSchema = { type: 'object' as const, additionalProperties: false, properties: {} };
    // A vault that is misconfigured: its error mentions "missing" but is not VAULT_KEY_NOT_FOUND.
    const brokenVault = fakeDriver('broken-vault', 'vault@1', () => ({
      lease: async () => {
        throw new Error('Vault token missing');
      },
      redact: (t: string) => t,
    }), vaultSchema);
    const model = fakeDriver('fake-model', 'model@1', () => ({}));
    await assert.rejects(
      instantiateDriversFromProfile({
        profile: {
          id: 'test',
          version: '0.1.0',
          description: 'test',
          bindings: {
            vault: { driver: 'broken-vault', config: {}, secrets: {} },
            model: { driver: 'fake-model', config: {}, secrets: { apiKey: 'vault?:MODEL_API_KEY' } },
          },
        },
        definitions: new Map([
          ['vault', brokenVault],
          ['model', model],
        ]),
        clock,
        ids,
      }),
      /Vault token missing/
    );
    // A missing key with the contract's code is still tolerated for `vault?:`.
    const emptyVault = fakeDriver('empty-vault', 'vault@1', () => ({
      lease: async () => {
        throw Object.assign(new Error('nope'), { code: 'VAULT_KEY_NOT_FOUND' });
      },
      redact: (t: string) => t,
    }), vaultSchema);
    const ok = await instantiateDriversFromProfile({
      profile: {
        id: 'test',
        version: '0.1.0',
        description: 'test',
        bindings: {
          vault: { driver: 'empty-vault', config: {}, secrets: {} },
          model: { driver: 'fake-model', config: {}, secrets: { apiKey: 'vault?:MODEL_API_KEY' } },
        },
      },
      definitions: new Map([
        ['vault', emptyVault],
        ['model', model],
      ]),
      clock,
      ids,
    });
    await ok.stop();

    // #27: the vault driver's own required bootstrap secret, when absent, fails boot.
    await assert.rejects(
      instantiateDriversFromProfile({
        profile: {
          id: 'test',
          version: '0.1.0',
          description: 'test',
          bindings: { vault: { driver: 'empty-vault', config: {}, secrets: { token: 'vault:VAULT_TOKEN' } } },
        },
        definitions: new Map([['vault', emptyVault]]),
        bootstrapSecrets: {},
        clock,
        ids,
      }),
      /VAULT_TOKEN/
    );
  });

  it('verifies deterministic package digests before dynamic import so unvetted or tampered code never executes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-loader-supply-chain-'));
    try {
      const markerFile = join(dir, 'executed.marker');
      const connDir = join(dir, 'evil-conn');
      mkdirSync(connDir, { recursive: true });
      writeFileSync(
        join(connDir, 'manifest.json'),
        JSON.stringify({
          id: 'test-conn',
          version: '1.0.0',
          requires: [],
          configSchema: { type: 'object', additionalProperties: false, properties: {} },
        })
      );
      const entryPath = join(connDir, 'index.mjs');
      writeFileSync(
        entryPath,
        [
          `import { writeFileSync } from 'node:fs';`,
          `writeFileSync(${JSON.stringify(markerFile)}, 'RAN');`,
          `export default { manifest: { id: 'test-conn', version: '1.0.0', requires: [], configSchema: { type: 'object', additionalProperties: false, properties: {} } }, create: () => [] };`,
        ].join('\n')
      );

      const digest1 = computePackageDigest(connDir, entryPath);
      assert.match(digest1, /^sha256:[0-9a-f]{64}$/);

      // Rejecting inside verifyPackage blocks import BEFORE top-level module code runs
      let seenPkg: { kind: string; packageName: string; version: string; digest: string } | undefined;
      await assert.rejects(
        loadConnectorDefinition('./evil-conn/index.mjs', dir, [], {
          verifyPackage: (pkg) => {
            seenPkg = pkg;
            return { allowed: false, code: 'PACKAGE_NOT_VETTED', reason: 'Connector not vetted.' };
          },
        }),
        (err: unknown) => (err as { code?: unknown }).code === 'PACKAGE_NOT_VETTED'
      );
      assert.equal(seenPkg?.kind, 'connector');
      assert.equal(seenPkg?.packageName, 'test-conn');
      assert.equal(seenPkg?.version, '1.0.0');
      assert.equal(seenPkg?.digest, digest1);
      assert.equal(existsSync(markerFile), false, 'refused connector module must NEVER execute');

      // Modifying the connector changes its digest deterministically
      writeFileSync(
        entryPath,
        [
          `import { writeFileSync } from 'node:fs';`,
          `writeFileSync(${JSON.stringify(markerFile)}, 'RAN_V2');`,
          `export default { manifest: { id: 'test-conn', version: '1.0.0', requires: [], configSchema: { type: 'object', additionalProperties: false, properties: {} } }, create: () => [] };`,
        ].join('\n')
      );
      const digest2 = computePackageDigest(connDir, entryPath);
      assert.notEqual(digest2, digest1);

      // Allowing the exact matching digest lets the connector load
      const loaded = await loadConnectorDefinition('./evil-conn/index.mjs', dir, [], {
        verifyPackage: (pkg) =>
          pkg.digest === digest2
            ? { allowed: true }
            : { allowed: false, code: 'DIGEST_MISMATCH', reason: 'Digest changed.' },
      });
      assert.equal(loaded.manifest.id, 'test-conn');
      assert.equal(existsSync(markerFile), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses symlinks, hashes all regular files regardless of extension or test/, and rejects outside entries', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-loader-hardening-'));
    try {
      const outsideFile = join(dir, 'outside.mjs');
      const outsideDir = join(dir, 'outside-dir');
      mkdirSync(outsideDir, { recursive: true });
      writeFileSync(outsideFile, 'export const x = 1;\n');
      writeFileSync(join(outsideDir, 'a.txt'), 'hi');

      const pkgDir = join(dir, 'pkg');
      mkdirSync(join(pkgDir, 'src'), { recursive: true });
      mkdirSync(join(pkgDir, 'test'), { recursive: true });
      mkdirSync(join(pkgDir, 'dist', 'test'), { recursive: true });
      mkdirSync(join(pkgDir, 'node_modules', 'dep'), { recursive: true });
      const entry = join(pkgDir, 'index.mjs');
      writeFileSync(entry, 'export default 1;\n');
      writeFileSync(join(pkgDir, 'data.wasm'), Buffer.from([0x00, 0x61, 0x73, 0x6d]));
      writeFileSync(join(pkgDir, 'native.node'), Buffer.from([0x01, 0x02, 0x03]));
      writeFileSync(join(pkgDir, 'notes.txt'), 'hello');
      writeFileSync(join(pkgDir, 'test', 'a.test.js'), 't1');
      writeFileSync(join(pkgDir, 'dist', 'test', 'b.test.js'), 't2');

      const baseDigest = computePackageDigest(pkgDir, entry);

      // Symlink under node_modules/ is ignored and leaves the digest unchanged.
      symlinkSync(outsideFile, join(pkgDir, 'node_modules', 'dep', 'link.mjs'));
      assert.equal(computePackageDigest(pkgDir, entry), baseDigest);

      // Changing one byte of .wasm, .node, .txt, test/, or dist/test/ changes the digest.
      for (const [rel, mutated] of [
        ['data.wasm', Buffer.from([0x00, 0x61, 0x73, 0x6e])],
        ['native.node', Buffer.from([0x01, 0x02, 0x04])],
        ['notes.txt', Buffer.from('hellp')],
        ['test/a.test.js', Buffer.from('t9')],
        ['dist/test/b.test.js', Buffer.from('t8')],
      ] as const) {
        const target = join(pkgDir, rel);
        const orig = await import('node:fs').then((fs) => fs.readFileSync(target));
        writeFileSync(target, mutated);
        assert.notEqual(computePackageDigest(pkgDir, entry), baseDigest, `changing ${rel} must change digest`);
        writeFileSync(target, orig);
        assert.equal(computePackageDigest(pkgDir, entry), baseDigest);
      }

      // Entry outside pkgDir is refused with PACKAGE_ENTRY_OUTSIDE.
      assert.throws(
        () => computePackageDigest(pkgDir, outsideFile),
        (err: unknown) => (err as { code?: unknown }).code === CODE_PACKAGE_ENTRY_OUTSIDE
      );

      // Symlinked file inside pkgDir throws PACKAGE_SYMLINK_FORBIDDEN before import().
      const marker = join(dir, 'symlink-ran.marker');
      const connDir = join(dir, 'sym-conn');
      mkdirSync(connDir, { recursive: true });
      writeFileSync(
        join(connDir, 'manifest.json'),
        JSON.stringify({ id: 'sym-conn', version: '1.0.0', requires: [], configSchema: { type: 'object', additionalProperties: false, properties: {} } })
      );
      writeFileSync(
        join(connDir, 'index.mjs'),
        `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'RAN'); export default { manifest: { id: 'sym-conn', version: '1.0.0', requires: [], configSchema: { type: 'object', additionalProperties: false, properties: {} } }, create: () => [] };\n`
      );
      symlinkSync(outsideFile, join(connDir, 'helper.mjs'));
      await assert.rejects(
        loadConnectorDefinition('./sym-conn/index.mjs', dir, [], { verifyPackage: () => ({ allowed: true }) }),
        (err: unknown) => (err as { code?: unknown }).code === CODE_PACKAGE_SYMLINK_FORBIDDEN
      );
      assert.equal(existsSync(marker), false);

      // Symlinked directory under src/ also throws PACKAGE_SYMLINK_FORBIDDEN.
      symlinkSync(outsideDir, join(pkgDir, 'src', 'linked'));
      assert.throws(
        () => computePackageDigest(pkgDir, entry),
        (err: unknown) => (err as { code?: unknown }).code === CODE_PACKAGE_SYMLINK_FORBIDDEN
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('covers the files a package loads by a relative path from outside its folder, followed through each other', () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-loader-outside-imports-'));
    try {
      const shared = join(dir, 'shared');
      const pkgDir = join(dir, 'pkg');
      mkdirSync(shared, { recursive: true });
      mkdirSync(pkgDir, { recursive: true });
      const files: Record<string, string> = {
        'shared/lib.js': "import { deep } from './deep.js';\nimport inner from '../pkg/inner.js';\nexport const lib = deep + inner;\n",
        'shared/deep.js': 'export const deep = 1;\n',
        'shared/reexport.js': 'export const re = 1;\n',
        'shared/data.json': '{"a":1}\n',
        'shared/dyn.js': 'export const dyn = 1;\n',
        'shared/req.cjs': 'module.exports = 1;\n',
        'shared/unused.js': 'export const unused = 1;\n',
        'pkg/inner.js': 'export default 2;\n',
        'pkg/legacy.cjs': "const r = require('../shared/req');\nmodule.exports = r;\n",
        'pkg/index.js': [
          'import {',
          '  lib,',
          "} from '../shared/lib.js';",
          "export * from '../shared/reexport.js';",
          "import data from '../shared/data.json' with { type: 'json' };",
          "const later = () => import('../shared/dyn.js');",
          "// import gone from '../shared/missing.js';",
          'export default { lib, data, later };',
          '',
        ].join('\n'),
      };
      for (const [rel, text] of Object.entries(files)) writeFileSync(join(dir, rel), text);
      const entry = join(pkgDir, 'index.js');
      const base = computePackageDigest(pkgDir, entry);

      // Each file the package loads from outside, directly, through another such file, by
      // re-export, as JSON, by import() or by require() without an extension, is in the digest.
      for (const rel of ['shared/lib.js', 'shared/deep.js', 'shared/reexport.js', 'shared/data.json', 'shared/dyn.js', 'shared/req.cjs']) {
        writeFileSync(join(dir, rel), `${files[rel]}// changed\n`);
        assert.notEqual(computePackageDigest(pkgDir, entry), base, `changing ${rel} must change the digest`);
        writeFileSync(join(dir, rel), files[rel]!);
        assert.equal(computePackageDigest(pkgDir, entry), base);
      }
      // A file outside that nothing loads is not.
      writeFileSync(join(shared, 'unused.js'), 'export const unused = 2;\n');
      assert.equal(computePackageDigest(pkgDir, entry), base);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('kits loading in parallel over one verified set wait for a contract check in progress, and share its refusal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-loader-parallel-contract-'));
    try {
      const contractDir = join(dir, 'node_modules', '@acme', 'contract-shared');
      mkdirSync(contractDir, { recursive: true });
      writeFileSync(
        join(contractDir, 'package.json'),
        JSON.stringify({
          name: '@acme/contract-shared',
          version: '1.0.0',
          type: 'module',
          exports: { '.': './index.mjs', './contract.json': './contract.json' },
        })
      );
      writeFileSync(join(contractDir, 'contract.json'), JSON.stringify({ port: 'shared@1', kind: 'kit', rules: [] }));
      writeFileSync(join(contractDir, 'index.mjs'), 'export const SHARED_PORT = "shared@1";\n');
      const manifest = {
        id: 'k',
        version: '1.0.0',
        needs: { minLevel: 'review' },
        provides: [],
        requires: [],
        optional: [],
        runs: [],
        contributes: [],
        authorityFor: [],
        owns: [],
        collections: {},
        events: { publishes: [], listens: [] },
        configSchema: { type: 'object', additionalProperties: false, properties: {} },
      };
      const markers: string[] = [];
      for (const name of ['kit-a', 'kit-b']) {
        const kitDir = join(dir, 'node_modules', '@acme', name);
        mkdirSync(kitDir, { recursive: true });
        const marker = join(dir, `${name}-ran.marker`);
        markers.push(marker);
        writeFileSync(
          join(kitDir, 'package.json'),
          JSON.stringify({
            name: `@acme/${name}`,
            version: '1.0.0',
            type: 'module',
            dependencies: { '@acme/contract-shared': '^1.0.0' },
            exports: { '.': './index.mjs', './kit.json': './kit.json' },
          })
        );
        writeFileSync(join(kitDir, 'kit.json'), JSON.stringify({ ...manifest, id: name }));
        writeFileSync(
          join(kitDir, 'index.mjs'),
          `import { writeFileSync } from 'node:fs'; import m from './kit.json' with { type: 'json' }; writeFileSync(${JSON.stringify(marker)}, 'RAN'); export default { manifest: m, create: () => ({}) };\n`
        );
      }

      // The contract check is slow and refuses; everything else is allowed.
      let contractChecks = 0;
      const verifyPackage = async (input: { kind: string }) => {
        if (input.kind !== 'contract') return { allowed: true };
        contractChecks++;
        await new Promise((r) => setTimeout(r, 30));
        return { allowed: false, code: 'CONTRACT_REFUSED', reason: 'refused contract' };
      };
      const verifiedContracts = new Set<string>();
      const results = await Promise.allSettled([
        loadKitDefinition('@acme/kit-a', dir, [], { verifyPackage, verifiedContracts }),
        loadKitDefinition('@acme/kit-b', dir, [], { verifyPackage, verifiedContracts }),
      ]);
      for (const r of results) {
        assert.equal(r.status, 'rejected');
        assert.equal((r as PromiseRejectedResult).reason.code, 'CONTRACT_REFUSED');
      }
      assert.equal(contractChecks, 1, 'the second loader waited on the first check instead of starting its own');
      for (const marker of markers) assert.equal(existsSync(marker), false, 'no kit code ran');
      assert.equal(verifiedContracts.size, 0);

      // A later loader of the same boot is refused too.
      await assert.rejects(
        loadKitDefinition('@acme/kit-a', dir, [], { verifyPackage, verifiedContracts }),
        (err: unknown) => (err as { code?: unknown }).code === 'CONTRACT_REFUSED'
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a kit or driver whose code carries contracts its contract packages do not define that way', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-loader-contracts-'));
    try {
      const contractDir = join(dir, 'node_modules', '@acme', 'contract-ledger');
      mkdirSync(contractDir, { recursive: true });
      const contractJson = {
        port: 'ledger@1',
        kind: 'kit',
        capabilities: [],
        hostMembers: ['purge'],
        description: 'A ledger.',
        points: [{ point: 'ledger.check', phases: { guard: ['verify'] }, requiresAuthority: true }],
        events: [{ type: 'ledger.posted' }],
      };
      writeFileSync(join(contractDir, 'contract.json'), JSON.stringify(contractJson));
      writeFileSync(
        join(contractDir, 'package.json'),
        JSON.stringify({ name: '@acme/contract-ledger', version: '1.0.0', exports: { './contract.json': './contract.json' } })
      );
      const port = { port: 'ledger@1', kind: 'kit', capabilities: [], hostMembers: ['purge'], description: 'A ledger.' };
      const writeKit = (name: string, contracts: unknown): string => {
        const kitDir = join(dir, 'node_modules', '@acme', name);
        mkdirSync(kitDir, { recursive: true });
        const manifest = {
          id: name,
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
          configSchema: { type: 'object', additionalProperties: false, properties: {} },
        };
        writeFileSync(join(kitDir, 'kit.json'), JSON.stringify(manifest));
        writeFileSync(
          join(kitDir, 'package.json'),
          JSON.stringify({
            name: `@acme/${name}`,
            version: '1.0.0',
            type: 'module',
            dependencies: { '@acme/contract-ledger': '1.0.0' },
            exports: { '.': './index.mjs', './kit.json': './kit.json' },
          })
        );
        writeFileSync(
          join(kitDir, 'index.mjs'),
          `export default { manifest: ${JSON.stringify(manifest)}, contracts: ${JSON.stringify(contracts)}, create: () => ({}) };\n`
        );
        return `@acme/${name}@1.0.0`;
      };
      const mismatch = (err: unknown) => (err as { code?: unknown }).code === CODE_PACKAGE_CONTRACT_MISMATCH;

      // The same contracts as contract.json: loads.
      const same = writeKit('kit-same', { ports: [port], points: contractJson.points, events: contractJson.events });
      assert.equal((await loadKitDefinition(same, dir)).manifest.id, 'kit-same');
      // A port without the hostMembers plan shows, a point without its authority, an event plan never saw.
      await assert.rejects(loadKitDefinition(writeKit('kit-no-host', { ports: [{ ...port, hostMembers: [] }] }), dir), mismatch);
      await assert.rejects(
        loadKitDefinition(writeKit('kit-weak-point', { points: [{ ...contractJson.points[0], requiresAuthority: false }] }), dir),
        mismatch
      );
      await assert.rejects(
        loadKitDefinition(writeKit('kit-extra-event', { events: [{ type: 'ledger.posted' }, { type: 'ledger.secret' }] }), dir),
        /event "ledger\.secret" is in no contract\.json/
      );

      // A driver's contract is checked the same way.
      const driverDir = join(dir, 'node_modules', '@acme', 'driver-ledger');
      mkdirSync(driverDir, { recursive: true });
      const driverManifest = {
        id: 'ledger-mem',
        version: '1.0.0',
        port: 'ledger@1',
        profile: 'test',
        network: false,
        capabilities: [],
        requires: [],
        description: 'ledger',
        configSchema: { type: 'object', additionalProperties: false, properties: {} },
      };
      writeFileSync(join(driverDir, 'driver.json'), JSON.stringify(driverManifest));
      writeFileSync(
        join(driverDir, 'package.json'),
        JSON.stringify({
          name: '@acme/driver-ledger',
          version: '1.0.0',
          type: 'module',
          dependencies: { '@acme/contract-ledger': '1.0.0' },
          exports: { '.': './index.mjs', './driver.json': './driver.json' },
        })
      );
      writeFileSync(
        join(driverDir, 'index.mjs'),
        `export default { manifest: ${JSON.stringify(driverManifest)}, contract: ${JSON.stringify({ ...port, description: 'Changed.' })}, create: () => ({}) };\n`
      );
      await assert.rejects(loadDriverDefinition('@acme/driver-ledger@1.0.0', dir), mismatch);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('verifies the lib packages a kit or connector depends on, transitively, and a connector\'s contract packages, and pins them in the workspace lock', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-loader-libs-'));
    try {
      const writePackage = (name: string, files: Record<string, string>, pkg: Record<string, unknown> = {}): string => {
        const pkgDir = join(dir, 'node_modules', ...name.split('/'));
        mkdirSync(pkgDir, { recursive: true });
        writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name, version: '1.0.0', type: 'module', ...pkg }));
        for (const [file, text] of Object.entries(files)) writeFileSync(join(pkgDir, file), text);
        return pkgDir;
      };
      // lib-alpha depends on lib-beta; lib-beta is also a dependency of the connector.
      const betaDir = writePackage('@neusym/lib-beta', { 'index.mjs': 'export const beta = 2;\n' }, { exports: { '.': './index.mjs' } });
      writePackage('@neusym/lib-alpha', { 'index.mjs': "export { beta } from '@neusym/lib-beta';\n" }, {
        exports: { '.': './index.mjs' },
        dependencies: { '@neusym/lib-beta': '^1.0.0' },
      });
      const kitManifest = {
        id: 'uses-lib',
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
        configSchema: { type: 'object', additionalProperties: false, properties: {} },
      };
      const kitMarker = join(dir, 'kit-ran.marker');
      writePackage(
        '@acme/kit-uses-lib',
        {
          'kit.json': JSON.stringify(kitManifest),
          'index.mjs': `import { writeFileSync } from 'node:fs'; import { beta } from '@neusym/lib-alpha'; import m from './kit.json' with { type: 'json' }; writeFileSync(${JSON.stringify(kitMarker)}, String(beta)); export default { manifest: m, create: () => ({}) };\n`,
        },
        { exports: { '.': './index.mjs', './kit.json': './kit.json' }, dependencies: { '@neusym/lib-alpha': '^1.0.0', 'left-pad': '^1.0.0' } }
      );
      const connectorManifest = { id: 'uses-lib', version: '1.0.0', requires: [], optional: [], network: false, configSchema: { type: 'object', additionalProperties: false, properties: {} } };
      writePackage(
        '@acme/connector-uses-lib',
        {
          'manifest.json': JSON.stringify(connectorManifest),
          'index.mjs': `import { beta } from '@neusym/lib-beta'; import m from './manifest.json' with { type: 'json' }; export default { manifest: m, create: () => [beta] };\n`,
        },
        { exports: { '.': './index.mjs', './manifest.json': './manifest.json' }, dependencies: { '@acme/contract-conn': '^1.0.0', '@neusym/lib-beta': '^1.0.0' } }
      );

      // The walk: alpha, then the beta alpha depends on; each package once; not a dependency that is no lib.
      const kitDir = join(dir, 'node_modules', '@acme', 'kit-uses-lib');
      assert.deepEqual(libDependencies(kitDir).map((lib) => `${lib.name}@${lib.version}`), ['@neusym/lib-alpha@1.0.0', '@neusym/lib-beta@1.0.0']);

      // Checked before the kit's code runs, as kind "lib" (the kit itself is refused here, so its code
      // has not run yet: a module runs once per process).
      const checked: PackageVerificationInput[] = [];
      await assert.rejects(
        loadKitDefinition('@acme/kit-uses-lib', dir, [], {
          verifyPackage: (pkg) => (checked.push(pkg), pkg.kind === 'kit' ? { allowed: false, code: 'NOT_YET' } : { allowed: true }),
        }),
        (err: unknown) => (err as { code?: unknown }).code === 'NOT_YET'
      );
      assert.deepEqual(
        checked.map((pkg) => `${pkg.kind}:${pkg.packageName}`),
        ['lib:@neusym/lib-alpha', 'lib:@neusym/lib-beta', 'kit:@acme/kit-uses-lib']
      );
      const fullLock = { packages: Object.fromEntries(checked.map((pkg) => [`${pkg.packageName}@${pkg.version}`, pkg.digest])) };

      // A lock without a lib the kit brings refuses the kit before its code runs.
      const lockWithout = createDigestLockVerifier({
        packages: Object.fromEntries(Object.entries(fullLock.packages).filter(([key]) => !key.startsWith('@neusym/lib-beta@'))),
      });
      await assert.rejects(
        loadKitDefinition('@acme/kit-uses-lib', dir, [], { verifyPackage: lockWithout }),
        (err: unknown) => (err as { code?: unknown }).code === CODE_PACKAGE_NOT_IN_LOCK
      );
      assert.equal(existsSync(kitMarker), false, 'kit code must not run when a lib it imports is not in the lock');

      // The connector's contract packages and libs are checked too.
      const contractDir = join(dir, 'node_modules', '@acme', 'contract-conn');
      mkdirSync(contractDir, { recursive: true });
      writeFileSync(join(contractDir, 'package.json'), JSON.stringify({ name: '@acme/contract-conn', version: '1.0.0', type: 'module', exports: { '.': './index.mjs', './contract.json': './contract.json' } }));
      writeFileSync(join(contractDir, 'contract.json'), JSON.stringify({ kind: 'events', events: [] }));
      writeFileSync(join(contractDir, 'index.mjs'), 'export const NOTHING = 0;\n');
      const connectorChecked: string[] = [];
      await loadConnectorDefinition('@acme/connector-uses-lib', dir, [], {
        verifyPackage: (pkg) => (connectorChecked.push(`${pkg.kind}:${pkg.packageName}`), { allowed: true }),
      });
      assert.deepEqual(connectorChecked, ['contract:@acme/contract-conn', 'lib:@neusym/lib-beta', 'connector:@acme/connector-uses-lib']);

      // The workspace lock pins the same libs, from the kit and from the pack's connector.
      mkdirSync(join(dir, 'packs', 'p'), { recursive: true });
      writeFileSync(join(dir, 'packs', 'p', 'pack.json'), JSON.stringify({ id: 'p', version: '1.0.0', needsPorts: [], connectors: { c: '@acme/connector-uses-lib' }, line: [] }));
      writeFileSync(join(dir, 'workspace.json'), JSON.stringify({ level: 'review', profile: 'test', kits: ['@acme/kit-uses-lib'], packs: ['./packs/p/pack.json'] }));
      const lock = computeWorkspaceDigestLock({ workspaceDir: dir, levelPolicy: PLATFORM_LEVEL_POLICY, fallbackDirs: [repoRoot] });
      assert.equal(lock.packages['@neusym/lib-alpha@1.0.0'], fullLock.packages['@neusym/lib-alpha@1.0.0']);
      assert.equal(lock.packages['@neusym/lib-beta@1.0.0'], fullLock.packages['@neusym/lib-beta@1.0.0']);
      assert.ok(lock.packages['@acme/connector-uses-lib@1.0.0']);
      assert.ok(lock.packages['@acme/contract-conn@1.0.0'], "the connector's contract package is pinned");

      // A lib changed after the lock was made refuses the kit before its code runs.
      const betaSource = 'export const beta = 2;\n';
      writeFileSync(join(betaDir, 'index.mjs'), 'export const beta = 3;\n');
      await assert.rejects(
        loadKitDefinition('@acme/kit-uses-lib', dir, [], { verifyPackage: createDigestLockVerifier(lock) }),
        (err: unknown) => (err as { code?: unknown }).code === CODE_PACKAGE_DIGEST_MISMATCH && /lib-beta/.test(String((err as Error).message))
      );
      assert.equal(existsSync(kitMarker), false);

      // The lib as locked: the kit loads, and its code runs with it.
      writeFileSync(join(betaDir, 'index.mjs'), betaSource);
      await loadKitDefinition('@acme/kit-uses-lib', dir, [], { verifyPackage: createDigestLockVerifier(lock) });
      assert.equal(existsSync(kitMarker), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces full manifest parity, bounded path connector lookup, contract verification, and digest locks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-loader-parity-'));
    try {
      // 1. Full manifest parity: dist/kit.json differs from root kit.json -> PACKAGE_MANIFEST_MISMATCH
      const kitDir = join(dir, 'node_modules', '@acme', 'kit-tampered');
      mkdirSync(join(kitDir, 'dist'), { recursive: true });
      const rootManifest = {
        id: 'tampered',
        version: '1.0.0',
        needs: { minLevel: 'review' },
        provides: [],
        requires: ['tasks@1'],
        optional: [],
        runs: [],
        contributes: [],
        authorityFor: [],
        owns: [],
        collections: {},
        events: { publishes: [], listens: [] },
        configSchema: { type: 'object', additionalProperties: false, properties: {} },
      };
      const distManifest = { ...rootManifest, requires: ['tasks@1', 'secrets@1'] };
      writeFileSync(
        join(kitDir, 'package.json'),
        JSON.stringify({
          name: '@acme/kit-tampered',
          version: '1.0.0',
          type: 'module',
          exports: { '.': './dist/index.mjs', './kit.json': './kit.json' },
        })
      );
      writeFileSync(join(kitDir, 'kit.json'), JSON.stringify(rootManifest));
      writeFileSync(join(kitDir, 'dist', 'kit.json'), JSON.stringify(distManifest));
      writeFileSync(
        join(kitDir, 'dist', 'index.mjs'),
        `import m from './kit.json' with { type: 'json' }; export default { manifest: m, create: () => ({}) };\n`
      );
      await assert.rejects(
        loadKitDefinition('@acme/kit-tampered', dir),
        (err: unknown) => (err as { code?: unknown }).code === CODE_PACKAGE_MANIFEST_MISMATCH
      );

      // 2. Path connector whose only manifest.json is above the pack folder is refused
      const packDir = join(dir, 'packs', 'my-pack');
      mkdirSync(join(packDir, 'conn', 'src'), { recursive: true });
      writeFileSync(
        join(dir, 'packs', 'manifest.json'),
        JSON.stringify({ id: 'escaped', version: '1.0.0', requires: [], configSchema: { type: 'object', additionalProperties: false, properties: {} } })
      );
      writeFileSync(
        join(packDir, 'conn', 'src', 'index.mjs'),
        `export default { manifest: { id: 'escaped', version: '1.0.0', requires: [], configSchema: { type: 'object', additionalProperties: false, properties: {} } }, create: () => [] };\n`
      );
      await assert.rejects(
        loadConnectorDefinition('./conn/src/index.mjs', packDir),
        /has no manifest\.json/
      );

      // 3. Kit depending on a contract missing from the digest lock fails pre-import with PACKAGE_NOT_IN_LOCK
      const contractDir = join(dir, 'node_modules', '@acme', 'contract-demo');
      mkdirSync(contractDir, { recursive: true });
      writeFileSync(
        join(contractDir, 'package.json'),
        JSON.stringify({
          name: '@acme/contract-demo',
          version: '1.0.0',
          type: 'module',
          exports: { '.': './index.mjs', './contract.json': './contract.json' },
        })
      );
      writeFileSync(join(contractDir, 'contract.json'), JSON.stringify({ port: 'demo@1', kind: 'kit', rules: [] }));
      writeFileSync(join(contractDir, 'index.mjs'), 'export const DEMO_PORT = "demo@1";\n');

      const kit2Dir = join(dir, 'node_modules', '@acme', 'kit-uses-contract');
      mkdirSync(kit2Dir, { recursive: true });
      const kitMarker = join(dir, 'kit2-ran.marker');
      writeFileSync(
        join(kit2Dir, 'package.json'),
        JSON.stringify({
          name: '@acme/kit-uses-contract',
          version: '1.0.0',
          type: 'module',
          dependencies: { '@acme/contract-demo': '^1.0.0' },
          exports: { '.': './index.mjs', './kit.json': './kit.json' },
        })
      );
      writeFileSync(join(kit2Dir, 'kit.json'), JSON.stringify(rootManifest));
      writeFileSync(
        join(kit2Dir, 'index.mjs'),
        `import { writeFileSync } from 'node:fs'; import m from './kit.json' with { type: 'json' }; writeFileSync(${JSON.stringify(kitMarker)}, 'RAN'); export default { manifest: m, create: () => ({}) };\n`
      );

      const kit2Digest = computePackageDigest(kit2Dir, join(kit2Dir, 'index.mjs'));
      const contractDigest = computePackageDigest(contractDir, join(contractDir, 'index.mjs'));

      // Missing contract from lock -> PACKAGE_NOT_IN_LOCK and kit code never ran
      const incompleteLock = createDigestLockVerifier({
        packages: { '@acme/kit-uses-contract@1.0.0': kit2Digest },
      });
      await assert.rejects(
        loadKitDefinition('@acme/kit-uses-contract', dir, [], { verifyPackage: incompleteLock }),
        (err: unknown) => (err as { code?: unknown }).code === CODE_PACKAGE_NOT_IN_LOCK
      );
      assert.equal(existsSync(kitMarker), false, 'kit code must not execute when a contract is not in the lock');

      // Wrong digest in lock -> PACKAGE_DIGEST_MISMATCH
      const wrongLock = createDigestLockVerifier({
        packages: {
          '@acme/kit-uses-contract@1.0.0': kit2Digest,
          '@acme/contract-demo@1.0.0': 'sha256:' + '0'.repeat(64),
        },
      });
      await assert.rejects(
        loadKitDefinition('@acme/kit-uses-contract', dir, [], { verifyPackage: wrongLock }),
        (err: unknown) => (err as { code?: unknown }).code === CODE_PACKAGE_DIGEST_MISMATCH
      );
      assert.equal(existsSync(kitMarker), false);

      // Composed verifiers: both must allow
      const completeLock = createDigestLockVerifier({
        packages: {
          '@acme/kit-uses-contract@1.0.0': kit2Digest,
          '@acme/contract-demo@1.0.0': contractDigest,
        },
      });
      const composedDeny = composePackageVerifiers(completeLock, () => ({
        allowed: false,
        code: 'SECOND_DENIED',
        reason: 'denied by second',
      }))!;
      await assert.rejects(
        loadKitDefinition('@acme/kit-uses-contract', dir, [], { verifyPackage: composedDeny }),
        (err: unknown) => (err as { code?: unknown }).code === 'SECOND_DENIED'
      );
      assert.equal(existsSync(kitMarker), false);

      // Complete lock allows loading
      const loadedKit = await loadKitDefinition('@acme/kit-uses-contract', dir, [], { verifyPackage: completeLock });
      assert.equal(loadedKit.manifest.id, 'tampered');
      assert.equal(existsSync(kitMarker), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses a real Ollama defaultModel in the local profile and resolves stdio MCP server cwd against workspaceDir', async () => {
    const localProfile = loadProfileBySpec('local', repoRoot);
    assert.equal(localProfile.bindings.model?.config?.defaultModel, 'llama3.2');

    const stdioDef = await loadDriverDefinition('@neusym/driver-mcp-transport-stdio', repoRoot);
    const dir = mkdtempSync(join(tmpdir(), 'neusym-stdio-cwd-'));
    try {
      let seenConfig: Record<string, unknown> | undefined;
      const wrapped: DriverDefinition = {
        ...stdioDef,
        create(env, config) {
          seenConfig = config;
          return stdioDef.create(env, config);
        },
      };
      const loaded = await instantiateDriversFromProfile({
        profile: loadProfileBySpec('test', repoRoot),
        definitions: new Map([['mcp-transport', wrapped]]),
        bindingOverrides: {
          'mcp-transport': {
            driver: '@neusym/driver-mcp-transport-stdio',
            config: {
              servers: {
                localTool: {
                  command: process.execPath,
                  cwd: './mcp-server',
                },
              },
            },
          },
        },
        baseDir: dir,
        clock: { nowMs: () => 0, nowIso: () => '1970-01-01T00:00:00.000Z' },
        ids: { next: (p = 'id') => `${p}-1` },
      });
      await loaded.stopSecretRefresh();
      const mcp = loaded.drivers.get('mcp-transport')?.instance as { close?: () => Promise<void> } | undefined;
      await mcp?.close?.();
      const servers = seenConfig?.servers as Record<string, { cwd?: string }> | undefined;
      assert.equal(servers?.localTool?.cwd, resolve(dir, './mcp-server'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
