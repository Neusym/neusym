import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { scaffoldKitPackage, verifyKitDirectory } from '../src/index.js';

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
});
