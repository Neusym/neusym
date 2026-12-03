import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { packageRoot } from '../src/package-root.js';

const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'neusym-tui-root-')));
after(() => rmSync(tmp, { recursive: true, force: true }));

function file(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

/** The package as npm or the workspace lays it out: its manifest and the built bin. */
function tuiPackage(dir: string): string {
  file(join(dir, 'package.json'), JSON.stringify({ name: '@neusym/tui', version: '0.1.0', type: 'module' }));
  // Some builds put a nameless package.json next to their output; the walk must pass it by.
  file(join(dir, 'dist', 'package.json'), JSON.stringify({ type: 'module' }));
  const main = join(dir, 'dist', 'src', 'main.js');
  file(main, '');
  return pathToFileURL(main).href;
}

/** A package the workspace boot resolves by name through the fallback root. */
function profilesPackage(nodeModules: string): void {
  const dir = join(nodeModules, '@neusym', 'profiles');
  file(join(dir, 'package.json'), JSON.stringify({ name: '@neusym/profiles', version: '0.1.0', exports: { './test': './test.profile.json' } }));
  file(join(dir, 'test.profile.json'), '{"id":"test"}');
}

/** What the loader does with a fallback root: Node's resolution from a file in that folder. */
function resolvesFrom(root: string, request: string): string | undefined {
  try {
    return createRequire(join(root, '__neusym_resolve__.cjs')).resolve(request);
  } catch {
    return undefined;
  }
}

describe('packageRoot', () => {
  it('finds apps/tui in a checkout, which resolves through the repository node_modules', () => {
    const repo = join(tmp, 'checkout');
    file(join(repo, 'package.json'), JSON.stringify({ name: 'neusym', private: true }));
    const url = tuiPackage(join(repo, 'apps', 'tui'));
    profilesPackage(join(repo, 'node_modules'));
    const root = packageRoot(url, '@neusym/tui');
    assert.equal(root, join(repo, 'apps', 'tui'));
    assert.equal(resolvesFrom(root, '@neusym/profiles/test'), join(repo, 'node_modules', '@neusym', 'profiles', 'test.profile.json'));
  });

  it('finds node_modules/@neusym/tui in a project install, which resolves hoisted packages', () => {
    const project = join(tmp, 'project');
    const url = tuiPackage(join(project, 'node_modules', '@neusym', 'tui'));
    profilesPackage(join(project, 'node_modules'));
    const root = packageRoot(url, '@neusym/tui');
    assert.equal(root, join(project, 'node_modules', '@neusym', 'tui'));
    assert.ok(resolvesFrom(root, '@neusym/profiles/test'));
  });

  it('finds the package in a global install, which resolves the dependencies npm nested under it', () => {
    const prefix = join(tmp, 'global', 'lib', 'node_modules');
    const pkg = join(prefix, '@neusym', 'tui');
    const url = tuiPackage(pkg);
    profilesPackage(join(pkg, 'node_modules'));
    const root = packageRoot(url, '@neusym/tui');
    assert.equal(root, pkg);
    assert.equal(resolvesFrom(root, '@neusym/profiles/test'), join(pkg, 'node_modules', '@neusym', 'profiles', 'test.profile.json'));
    // The fixed `../../../..` the bin used lands on the prefix's node_modules and misses them.
    const fixed = fileURLToPath(new URL('../../../..', url));
    assert.equal(resolvesFrom(fixed, '@neusym/profiles/test'), undefined);
  });

  it('refuses a module that is in no package of that name', () => {
    const url = pathToFileURL(join(tmp, 'loose', 'main.js')).href;
    file(fileURLToPath(url), '');
    assert.throws(() => packageRoot(url, '@neusym/tui'), /No package\.json of @neusym\/tui/);
  });
});
