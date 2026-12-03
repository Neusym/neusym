import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { createPrivateKey, sign as cryptoSign } from 'node:crypto';
import { computePackageDigest, generateEd25519SigningKeyPair } from '@neusym/loader';
import {
  canonicalKitRegistryPayload,
  runCli,
  scaffoldKitPackage,
  verifyKitDirectory,
  verifyKitRegistrySignature,
  type RegistryKitEntry,
  type SignedKitRegistryIndex,
} from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');
const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;

describe('neusym kit init (scaffold)', () => {
  it('takes only ids that name valid exports in the generated code', () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-kit-ids-'));
    try {
      for (const id of ['2fa', '9-lives', '-metrics', 'metrics-', 'custom--metrics', 'Metrics', 'a'.repeat(64)]) {
        assert.throws(() => scaffoldKitPackage(`runtime/${id}`, root), /Invalid kit id/, id);
      }
      for (const id of ['metrics', 'custom-metrics', 'v2-metrics', 'a1-b2']) {
        assert.equal(scaffoldKitPackage(`runtime/${id}`, root).id, id);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('in a repository like this one, writes a package that passes check:licensing and extends its base config', () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-kit-repo-'));
    try {
      const rootPkg = readJson<{ repository: unknown }>(join(repoRoot, 'package.json'));
      writeFileSync(
        join(root, 'package.json'),
        JSON.stringify({ name: 'kits-repo', private: true, repository: rootPkg.repository, workspaces: ['kits/*/*'] })
      );
      cpSync(join(repoRoot, 'LICENSE'), join(root, 'LICENSE'));
      cpSync(join(repoRoot, 'tsconfig.base.json'), join(root, 'tsconfig.base.json'));
      cpSync(join(repoRoot, 'scripts', 'ci', 'check-licensing.mjs'), join(root, 'scripts', 'ci', 'check-licensing.mjs'));
      // Of the projects a kit builds against, this repository has only the SDK.
      mkdirSync(join(root, 'core', 'sdk'), { recursive: true });
      writeFileSync(join(root, 'core', 'sdk', 'tsconfig.json'), '{}');

      const { kitDir } = scaffoldKitPackage('safety/answer-limit', root, { description: 'Refuses answers longer than a set limit.' });
      const pkg = readJson<Record<string, unknown>>(join(kitDir, 'package.json'));
      assert.equal(pkg.description, 'Refuses answers longer than a set limit.');
      assert.deepEqual(pkg.repository, {
        type: 'git',
        url: 'git+https://github.com/Neusym/neusym.git',
        directory: 'kits/safety/answer-limit',
      });
      assert.equal(pkg.homepage, 'https://github.com/Neusym/neusym/tree/main/kits/safety/answer-limit#readme');
      assert.deepEqual(pkg.bugs, { url: 'https://github.com/Neusym/neusym/issues' });
      assert.equal((pkg.devDependencies as Record<string, string>)['@types/node'], undefined, 'the repository brings its own');
      const check = spawnSync(process.execPath, [join(root, 'scripts', 'ci', 'check-licensing.mjs')], { encoding: 'utf8' });
      assert.equal(check.status, 0, check.stderr);
      assert.match(check.stdout, /PASS licensing/);

      assert.deepEqual(readJson(join(kitDir, 'tsconfig.json')), {
        extends: '../../../tsconfig.base.json',
        compilerOptions: { rootDir: '.', outDir: './dist' },
        references: [{ path: '../../../core/sdk' }],
        include: ['src/**/*.ts', 'test/**/*.ts', 'kit.json'],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('anywhere else, writes a kit whose tsconfig leads nowhere outside it, and that builds and passes its test', () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-kit-alone-'));
    try {
      // The project has the packages installed (here: this repository's), and nothing else of it.
      symlinkSync(join(repoRoot, 'node_modules'), join(root, 'node_modules'), 'dir');
      const { kitDir } = scaffoldKitPackage('runtime/custom-metrics', root);
      const pkg = readJson<Record<string, unknown>>(join(kitDir, 'package.json'));
      assert.equal(pkg.description, 'The custom-metrics kit (runtime) for Neusym environments.');
      assert.equal(pkg.repository, undefined, 'no root package.json names a repository');
      assert.equal((pkg.devDependencies as Record<string, string>)['@types/node'], '^22.14.0');
      const tsconfig = readFileSync(join(kitDir, 'tsconfig.json'), 'utf8');
      assert.doesNotMatch(tsconfig, /\.\.\//);
      assert.doesNotMatch(tsconfig, /"(extends|references)"/);

      const build = spawnSync(process.execPath, [join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', kitDir], {
        encoding: 'utf8',
      });
      assert.equal(build.status, 0, build.stdout + build.stderr);
      const test = spawnSync(process.execPath, ['--test', join(kitDir, 'dist', 'test', 'custom-metrics.test.js')], { encoding: 'utf8' });
      assert.equal(test.status, 0, test.stdout + test.stderr);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('kit verify accepts the lib packages a kit declares, and still refuses other packages', () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-kit-verify-'));
    try {
      const { kitDir } = scaffoldKitPackage('runtime/custom-metrics', root);
      const pkgPath = join(kitDir, 'package.json');
      const pkg = readJson<{ dependencies: Record<string, string> }>(pkgPath);
      const withDeps = (deps: Record<string, string>) =>
        writeFileSync(pkgPath, JSON.stringify({ ...pkg, dependencies: { ...pkg.dependencies, ...deps } }, null, 2));

      withDeps({ '@neusym/contract-tasks': '^0.1.0', '@neusym/lib-kit-helpers': '^0.1.0' });
      assert.deepEqual(verifyKitDirectory(kitDir), { valid: true, id: 'custom-metrics', errors: [] });

      withDeps({ '@neusym/lib-': '^0.1.0', '@neusym/kit-tasks': '^0.1.0', '@neusym/loader': '^0.1.0' });
      const refused = verifyKitDirectory(kitDir);
      assert.equal(refused.valid, false);
      assert.deepEqual(
        refused.errors.map((e) => /"([^"]+)"/.exec(e)?.[1]),
        ['@neusym/lib-', '@neusym/kit-tasks', '@neusym/loader']
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  describe('neusym kit add', () => {
    /** A built kit package installed in `wsDir`, its kit id not guessable from its name. */
    const installKit = (wsDir: string, name: string, kitId: string, version = '1.2.0'): string => {
      const dir = join(wsDir, 'node_modules', ...name.split('/'));
      mkdirSync(join(dir, 'dist'), { recursive: true });
      writeFileSync(join(dir, 'kit.json'), JSON.stringify({ id: kitId, version }));
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({ name, version, type: 'module', exports: { '.': './dist/index.js', './kit.json': './kit.json' } })
      );
      writeFileSync(join(dir, 'dist', 'index.js'), 'export default {};\n');
      return dir;
    };
    const signedRegistry = (entries: RegistryKitEntry[], keyId?: string) => {
      const kp = generateEd25519SigningKeyPair('reg-test');
      const unsigned = { format: 'neusym-kit-registry-v1' as const, entries };
      const valueBase64 = cryptoSign(null, Buffer.from(canonicalKitRegistryPayload(unsigned), 'utf8'), createPrivateKey(kp.privateKeyPem)).toString(
        'base64'
      );
      return {
        index: { ...unsigned, signature: { keyId: keyId ?? kp.keyId, algorithm: 'ed25519' as const, valueBase64 } },
        env: { NEUSYM_TRUSTED_PUBKEYS: JSON.stringify({ [kp.keyId]: kp.publicKeyPem }) },
      };
    };
    const entry = (name: string, version: string, digestSha256: string): RegistryKitEntry => ({
      name,
      version,
      section: 'runtime',
      description: 'metrics',
      provides: [],
      minLevel: 'review',
      digestSha256,
    });

    it('keys isolation by the id in kit.json, checks the installed digest against the signed index, and lists a package once', async () => {
      const root = mkdtempSync(join(tmpdir(), 'neusym-kit-add-'));
      try {
        const wsDir = join(root, 'ws');
        const kitDir = installKit(wsDir, '@acme/neusym-metrics', 'metrics');
        writeFileSync(join(wsDir, 'workspace.json'), JSON.stringify({ level: 'review', profile: 'test', kits: ['@acme/neusym-metrics@1.0.0'] }));
        const digest = computePackageDigest(kitDir, join(kitDir, 'dist', 'index.js'));
        const { index, env } = signedRegistry([entry('@acme/neusym-metrics', '1.2.0', digest)]);
        const regFile = join(root, 'registry-index.json');
        writeFileSync(regFile, JSON.stringify(index));
        const add = (...args: string[]) => runCli(['kit', 'add', ...args], undefined, { env });
        const wsNow = () => readJson<{ kits: string[]; isolation?: Record<string, string> }>(join(wsDir, 'workspace.json'));

        // A version the index does not list is refused, not swapped for the listed one.
        await assert.rejects(add('@acme/neusym-metrics@2.0.0', wsDir, '--registry', regFile), (err: unknown) => {
          assert.equal((err as { code?: unknown }).code, 'KIT_NOT_IN_REGISTRY');
          return true;
        });

        const added = await add('@acme/neusym-metrics', wsDir, '--registry', regFile, '--isolate');
        assert.equal(added.exitCode, 0);
        assert.deepEqual(
          (({ added: a, kitId, isolated, digestVerified }) => ({ a, kitId, isolated, digestVerified }))(
            JSON.parse(added.stdout) as Record<string, unknown>
          ),
          { a: '@acme/neusym-metrics@1.2.0', kitId: 'metrics', isolated: true, digestVerified: true }
        );
        // The listed version replaced the one the workspace had; isolation is keyed by kit.json's id.
        assert.deepEqual(wsNow(), { level: 'review', profile: 'test', kits: ['@acme/neusym-metrics@1.2.0'], isolation: { metrics: 'worker' } });

        // Installed files that are not the ones the registry signed are refused, and nothing is written.
        writeFileSync(join(kitDir, 'dist', 'index.js'), 'export default { changed: true };\n');
        const before = readFileSync(join(wsDir, 'workspace.json'), 'utf8');
        await assert.rejects(add('@acme/neusym-metrics', wsDir, '--registry', regFile), (err: unknown) => {
          assert.equal((err as { code?: unknown }).code, 'KIT_DIGEST_MISMATCH');
          return true;
        });
        assert.equal(readFileSync(join(wsDir, 'workspace.json'), 'utf8'), before);

        // --isolate needs the kit's own id: a package that is not installed is refused.
        await assert.rejects(add('@acme/not-installed', wsDir, '--isolate'), (err: unknown) => {
          assert.equal((err as { code?: unknown }).code, 'KIT_NOT_INSTALLED');
          return true;
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('takes no inherited property for a trusted key', async () => {
      for (const keyId of ['constructor', '__proto__', 'toString']) {
        const { index, env } = signedRegistry([entry('@acme/x', '1.0.0', 'a'.repeat(64))], keyId);
        await assert.rejects(
          verifyKitRegistrySignature(index as SignedKitRegistryIndex, JSON.parse(env.NEUSYM_TRUSTED_PUBKEYS) as Record<string, string>),
          (err: unknown) => (err as { code?: unknown }).code === 'REGISTRY_SIGNATURE_INVALID' && /untrusted keyId/.test((err as Error).message),
          keyId
        );
      }
    });

    it('edits workspace.yaml in place, keeping its comments, and refuses an edit that would not read back', async () => {
      const root = mkdtempSync(join(tmpdir(), 'neusym-kit-add-yaml-'));
      try {
        const wsDir = join(root, 'ws');
        installKit(wsDir, '@acme/neusym-metrics', 'metrics');
        const yamlFile = join(wsDir, 'workspace.yaml');
        writeFileSync(
          yamlFile,
          [
            '# The support environment.',
            'level: review   # read-only',
            'profile: test',
            '',
            'kits:',
            '  # tasks',
            '  - "@neusym/kit-tasks@0.1.0"      # queue and lifecycle',
            '  - "@acme/neusym-metrics@1.0.0"   # old metrics',
            '',
            'isolation:',
            '  tasks: inproc',
            '',
            'kitConfigs:',
            '  tasks: { maxQueued: 5 }',
            '',
          ].join('\n')
        );
        const added = await runCli(['kit', 'add', '@acme/neusym-metrics@1.2.0', wsDir, '--isolate'], undefined, { env: {} });
        assert.equal(JSON.parse(added.stdout).workspaceFile, yamlFile);
        assert.equal(
          readFileSync(yamlFile, 'utf8'),
          [
            '# The support environment.',
            'level: review   # read-only',
            'profile: test',
            '',
            'kits:',
            '  # tasks',
            '  - "@neusym/kit-tasks@0.1.0"      # queue and lifecycle',
            '  - "@acme/neusym-metrics@1.2.0"   # old metrics',
            '',
            'isolation:',
            '  tasks: inproc',
            '  metrics: worker',
            '',
            'kitConfigs:',
            '  tasks: { maxQueued: 5 }',
            '',
          ].join('\n')
        );

        // A kit new to a flow list, in a .yml file without isolation.
        rmSync(yamlFile);
        const ymlFile = join(wsDir, 'workspace.yml');
        writeFileSync(ymlFile, 'level: review\nprofile: test\nkits: ["@neusym/kit-tasks@0.1.0"]  # starter\n');
        await runCli(['kit', 'add', '@acme/neusym-metrics', wsDir, '--isolate'], undefined, { env: {} });
        assert.equal(
          readFileSync(ymlFile, 'utf8'),
          'level: review\nprofile: test\nkits: ["@neusym/kit-tasks@0.1.0", "@acme/neusym-metrics"]  # starter\n\nisolation:\n  metrics: worker\n'
        );

        // A flow list over several lines, which the edit does not follow: refused, the file left as it was.
        const odd = 'level: review\nprofile: test\nkits: [\n  "@neusym/kit-tasks@0.1.0"\n]\n';
        writeFileSync(ymlFile, odd);
        await assert.rejects(runCli(['kit', 'add', '@acme/neusym-metrics', wsDir], undefined, { env: {} }), /could not be edited in place/);
        assert.equal(readFileSync(ymlFile, 'utf8'), odd);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });
});
