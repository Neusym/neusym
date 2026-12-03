import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { packageRoot, resolvePackagePath } from '../src/index.js';

const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'neusym-package-root-')));
after(() => rmSync(tmp, { recursive: true, force: true }));

function file(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

/** A host package as npm or the workspace lays it out: its manifest and a built module, as `import.meta.url` names it. */
function hostPackage(dir: string, entry = 'dist/src/main.js'): string {
  file(join(dir, 'package.json'), JSON.stringify({ name: '@neusym/host', version: '0.1.0', type: 'module' }));
  // Some builds put a nameless package.json next to their output; the walk must pass it by.
  file(join(dir, 'dist', 'package.json'), JSON.stringify({ type: 'module' }));
  file(join(dir, entry), '');
  return pathToFileURL(join(dir, entry)).href;
}

/** A package the host resolves by name through its fallback root. */
function kitPackage(nodeModules: string): string {
  const dir = join(nodeModules, '@neusym', 'kit-tasks');
  file(join(dir, 'package.json'), JSON.stringify({ name: '@neusym/kit-tasks', version: '0.1.0', main: 'index.js' }));
  file(join(dir, 'index.js'), '');
  return join(dir, 'package.json');
}

/** A workspace folder outside every install: it resolves only through the fallback root. */
const elsewhere = join(tmp, 'workspace');
mkdirSync(elsewhere, { recursive: true });
const resolvesFrom = (root: string): string | undefined => {
  try {
    return resolvePackagePath('@neusym/kit-tasks', 'package.json', elsewhere, [root]);
  } catch {
    return undefined;
  }
};

describe('packageRoot', () => {
  it('in a checkout: apps/<host>, which resolves through the repository node_modules', () => {
    const repo = join(tmp, 'checkout');
    file(join(repo, 'package.json'), JSON.stringify({ name: 'neusym', private: true }));
    const url = hostPackage(join(repo, 'apps', 'host'));
    const kit = kitPackage(join(repo, 'node_modules'));
    const root = packageRoot(url, '@neusym/host');
    assert.equal(root, join(repo, 'apps', 'host'));
    assert.equal(resolvesFrom(root), kit);
  });

  it('in a project install: node_modules/@neusym/<host>, which resolves hoisted packages', () => {
    const project = join(tmp, 'project');
    file(join(project, 'package.json'), JSON.stringify({ name: 'my-environment' }));
    const url = hostPackage(join(project, 'node_modules', '@neusym', 'host'));
    const kit = kitPackage(join(project, 'node_modules'));
    const root = packageRoot(url, '@neusym/host');
    assert.equal(root, join(project, 'node_modules', '@neusym', 'host'));
    assert.equal(resolvesFrom(root), kit);
  });

  it('in a global install: the package, which resolves the dependencies npm nested under it', () => {
    const prefix = join(tmp, 'global', 'lib', 'node_modules');
    const pkg = join(prefix, '@neusym', 'host');
    const url = hostPackage(pkg);
    const kit = kitPackage(join(pkg, 'node_modules'));
    const root = packageRoot(url, '@neusym/host');
    assert.equal(root, pkg);
    assert.equal(resolvesFrom(root), kit);
    // The fixed `../../../..` the bins used lands on the prefix's node_modules and misses them.
    const fixed = fileURLToPath(new URL('../../../..', url));
    assert.equal(fixed.replace(/\/$/, ''), prefix);
    assert.equal(resolvesFrom(fixed), undefined);
  });

  it('nested under the package that depends on it, from a module deeper in dist/', () => {
    const nested = join(tmp, 'nested', 'node_modules', 'neusym', 'node_modules', '@neusym', 'host');
    const url = hostPackage(nested, 'dist/src/deeper/x.js');
    assert.equal(packageRoot(url, '@neusym/host'), nested);
    // A URL object works as the string does.
    assert.equal(packageRoot(new URL(url), '@neusym/host'), nested);
  });

  it('passes by a package.json that does not parse or names another package', () => {
    const outer = join(tmp, 'outer');
    file(join(outer, 'package.json'), JSON.stringify({ name: '@neusym/host' }));
    file(join(outer, 'mid', 'package.json'), '{ not json');
    file(join(outer, 'mid', 'inner', 'package.json'), JSON.stringify({ name: '@neusym/other' }));
    file(join(outer, 'mid', 'inner', 'main.js'), '');
    assert.equal(packageRoot(pathToFileURL(join(outer, 'mid', 'inner', 'main.js')), '@neusym/host'), outer);
  });

  it('refuses a module that is in no package of that name', () => {
    const loose = join(tmp, 'loose', 'main.js');
    file(loose, '');
    assert.throws(() => packageRoot(pathToFileURL(loose).href, '@neusym/host'), /No package\.json named "@neusym\/host" in .*loose.* or a folder above it/);
  });

  it('is this package in this checkout', () => {
    assert.equal(packageRoot(import.meta.url, '@neusym/loader'), realpathSync(join(import.meta.dirname, '..', '..')));
  });
});
