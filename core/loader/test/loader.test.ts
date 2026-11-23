import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import {
  assertSpecVersion,
  loadKitDefinition,
  loadKitManifestByPackage,
  loadProfileBySpec,
  loadWorkspaceContracts,
  mergeProfileBinding,
  parsePackageSpec,
  selectNeededEnginePorts,
  versionSatisfies,
} from '../src/index.js';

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
});
