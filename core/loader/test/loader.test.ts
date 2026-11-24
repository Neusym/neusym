import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import {
  assertSpecVersion,
  computePackageDigest,
  instantiateEnginesFromProfile,
  loadConnectorDefinition,
  loadKitDefinition,
  loadKitManifestByPackage,
  loadProfileBySpec,
  loadWorkspaceContracts,
  loadWorkspacePackConnectors,
  mergeProfileBinding,
  parsePackageSpec,
  planWorkspacePacks,
  selectNeededEnginePorts,
  versionSatisfies,
} from '../src/index.js';
import type { EngineDefinition } from '@nsym/sdk';

const repoRoot = resolve(import.meta.dirname, '../../../..');

describe('package specs and versions (loader)', () => {
  it('splits scoped and unscoped specs into name and requested version', () => {
    assert.deepEqual(parsePackageSpec('@nsym/kit-intake@0.1.0'), { name: '@nsym/kit-intake', version: '0.1.0' });
    assert.deepEqual(parsePackageSpec('@acme/custom-kit@^1.0.0'), { name: '@acme/custom-kit', version: '^1.0.0' });
    assert.deepEqual(parsePackageSpec('@nsym/kit-intake'), { name: '@nsym/kit-intake' });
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
    assert.doesNotThrow(() => assertSpecVersion('@nsym/kit-intake@0.1.0', '0.1.0', 'Kit'));
    assert.doesNotThrow(() => assertSpecVersion('@nsym/kit-intake', '7.0.0', 'Kit'));
    assert.throws(
      () => assertSpecVersion('@nsym/kit-intake@99.0.0', '0.1.0', 'Kit'),
      /Kit package "@nsym\/kit-intake" is version 0\.1\.0, but the workspace asks for "99\.0\.0"/
    );
  });

  it('checks kit and profile package versions before importing mismatched module code', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nsym-loader-ver-'));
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
    const intake = loadKitManifestByPackage('@nsym/kit-intake@0.1.0', repoRoot);
    const scheduler = loadKitManifestByPackage('@nsym/kit-scheduler', repoRoot);
    assert.equal(profile.id, 'test');
    assert.equal(intake.id, 'intake');
    assert.equal(intake.needs.minLevel, 'review');
    assert.ok(intake.provides.includes('intake@1'));
    assert.deepEqual(scheduler.provides, ['scheduler@1', 'timers@1']);
    assert.ok(scheduler.requires.includes('queue@1'));
  });

  it("reads a workspace's contracts from the contract packages its kits and engines depend on", async () => {
    const contracts = await loadWorkspaceContracts({
      kitSpecs: ['@nsym/kit-tenancy', '@nsym/kit-tasks'],
      engineSpecs: ['@nsym/engine-store-memory'],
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
      driver: '@nsym/engine-model-openai-compat',
      config: { baseUrl: 'http://127.0.0.1:11434/v1', defaultModel: 'local-default' },
      secrets: { apiKey: 'vault?:MODEL_API_KEY' },
    };
    const sameDriver = mergeProfileBinding(base, { config: { defaultModel: 'custom' } });
    assert.deepEqual(sameDriver.config, { baseUrl: 'http://127.0.0.1:11434/v1', defaultModel: 'custom' });
    assert.deepEqual(sameDriver.secrets, { apiKey: 'vault?:MODEL_API_KEY' });

    const swapped = mergeProfileBinding(base, { driver: '@nsym/engine-model-scripted' });
    assert.equal(swapped.driver, '@nsym/engine-model-scripted');
    assert.deepEqual(swapped.config, {});
    assert.deepEqual(swapped.secrets, {});
  });

  it('loads telemetry on demand: when spans are asked for explicitly, not by default or when off', () => {
    const select = (observe?: { spans?: 'off' | 'stages' }) =>
      [
        ...selectNeededEnginePorts({
          profile: {
            id: 'p',
            bindings: {
              store: { driver: '@nsym/engine-store-memory' },
              bus: { driver: '@nsym/engine-bus-inproc' },
              telemetry: { driver: '@nsym/engine-telemetry-jsonl' },
            },
          } as never,
          level: 'review',
          levelPolicy: { review: { ports: [] }, draft: { ports: [] }, execute: { ports: [] }, commit: { ports: [] } } as never,
          kits: [],
          getEngineManifest: (port) => ({ id: port, port: `${port}@1`, requires: [], capabilities: [] }) as never,
          ...(observe !== undefined ? { observe: observe as never } : {}),
        }).keys(),
      ].sort();
    assert.ok(!select().some((p) => p.startsWith('telemetry')), 'no observe block and no kit need: not loaded');
    assert.ok(select({ spans: 'stages' }).some((p) => p.startsWith('telemetry')));
    assert.ok(!select({ spans: 'off' }).some((p) => p.startsWith('telemetry')), 'spans off: no telemetry engine');
  });

  it('validates pack connectors and connectorConfigs at plan and boot, and resolves nested runner paths', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nsym-loader-packs-'));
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

      // resolveEngineConfigPaths resolves relative allowedMountRoots & workspaces paths without mutating input
      let capturedConfig: Record<string, unknown> | undefined;
      const fakeRunnerDef: EngineDefinition = {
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
              allowedMountRoots: { type: 'array', items: { type: 'string' } },
              workspaces: {
                type: 'object',
                additionalProperties: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['baseDir'],
                  properties: {
                    baseDir: { type: 'string' },
                    mounts: {
                      type: 'array',
                      items: {
                        type: 'object',
                        additionalProperties: false,
                        required: ['hostPath', 'target'],
                        properties: { hostPath: { type: 'string' }, target: { type: 'string' } },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        create(_env, cfg) {
          capturedConfig = cfg;
          return {};
        },
      };
      const rawWsConfig = {
        allowedMountRoots: ['./roots'],
        workspaces: {
          app: {
            baseDir: './repos/app',
            mounts: [{ hostPath: './cache/npm', target: '/cache/npm' }],
          },
        },
      };
      const loaded = await instantiateEnginesFromProfile({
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

  const fakeEngine = (
    id: string,
    port: string,
    create: EngineDefinition['create'],
    configSchema: EngineDefinition['manifest']['configSchema'] = { type: 'object', additionalProperties: false, properties: {} }
  ): EngineDefinition => ({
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

  it('review #22: stop() closes every engine even when one fails, and reports the failure', async () => {
    const closed: string[] = [];
    const loaded = await instantiateEnginesFromProfile({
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
        ['store', fakeEngine('fake-store', 'store@1', () => ({ close: async () => void closed.push('store') }))],
        [
          'telemetry',
          fakeEngine('bad-telemetry', 'telemetry@1', () => ({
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

  it("review #23/#27: vault failures that are not a missing key fail boot, as does the vault's own missing secret", async () => {
    const vaultSchema = { type: 'object' as const, additionalProperties: false, properties: {} };
    // A vault that is misconfigured: its error mentions "missing" but is not VAULT_KEY_NOT_FOUND.
    const brokenVault = fakeEngine('broken-vault', 'vault@1', () => ({
      lease: async () => {
        throw new Error('Vault token missing');
      },
      redact: (t: string) => t,
    }), vaultSchema);
    const model = fakeEngine('fake-model', 'model@1', () => ({}));
    await assert.rejects(
      instantiateEnginesFromProfile({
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
    const emptyVault = fakeEngine('empty-vault', 'vault@1', () => ({
      lease: async () => {
        throw Object.assign(new Error('nope'), { code: 'VAULT_KEY_NOT_FOUND' });
      },
      redact: (t: string) => t,
    }), vaultSchema);
    const ok = await instantiateEnginesFromProfile({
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

    // #27: the vault engine's own required bootstrap secret, when absent, fails boot.
    await assert.rejects(
      instantiateEnginesFromProfile({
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
    const dir = mkdtempSync(join(tmpdir(), 'nsym-loader-supply-chain-'));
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
});
