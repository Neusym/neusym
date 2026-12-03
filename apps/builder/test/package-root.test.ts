import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolvePackagePath } from '@neusym/loader';
import { loadKitCatalog } from '../src/catalog.js';
import { packageRoot } from '../src/package-root.js';

const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'neusym-build-root-')));
after(() => rmSync(tmp, { recursive: true, force: true }));

function file(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

/** The builder as npm or the workspace lays it out: its manifest, the built bin and env/. */
function builderPackage(dir: string): string {
  file(join(dir, 'package.json'), JSON.stringify({ name: '@neusym/builder', version: '0.1.0', type: 'module' }));
  file(join(dir, 'env', 'api', 'workspace.yaml'), 'level: draft\n');
  const main = join(dir, 'dist', 'src', 'main.js');
  file(main, '');
  return pathToFileURL(main).href;
}

/** An installed kit: package.json exporting its kit.json, and the manifest. */
function kitPackage(nodeModules: string, id: string): void {
  const dir = join(nodeModules, '@neusym', `kit-${id}`);
  file(
    join(dir, 'package.json'),
    JSON.stringify({ name: `@neusym/kit-${id}`, version: '0.1.0', license: 'Apache-2.0', exports: { '.': './index.js', './kit.json': './kit.json' } })
  );
  file(join(dir, 'kit.json'), JSON.stringify({ id, version: '0.1.0', needs: { minLevel: 'review' }, provides: [], requires: [], optional: [] }));
  file(join(dir, 'index.js'), '');
}

/** A folder to build an environment in, with no node_modules of its own. */
function emptyWorkspace(name: string): string {
  const dir = join(tmp, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe('packageRoot', () => {
  it('in a checkout: apps/builder, whose kits come from the repository node_modules', () => {
    const repo = join(tmp, 'checkout');
    file(join(repo, 'package.json'), JSON.stringify({ name: 'neusym', private: true }));
    const url = builderPackage(join(repo, 'apps', 'builder'));
    kitPackage(join(repo, 'node_modules'), 'alpha');
    const root = packageRoot(url, '@neusym/builder');
    assert.equal(root, join(repo, 'apps', 'builder'));
    const catalog = loadKitCatalog(emptyWorkspace('work-checkout'), [root]);
    assert.deepEqual(catalog.kits.map((k) => k.id), ['alpha']);
    assert.ok(resolvePackagePath('@neusym/kit-alpha', 'kit.json', emptyWorkspace('work-checkout'), [root]));
  });

  it('in a global install: the package, whose nested and hoisted kits both show', () => {
    const prefix = join(tmp, 'global', 'lib', 'node_modules');
    const pkg = join(prefix, '@neusym', 'builder');
    const url = builderPackage(pkg);
    kitPackage(join(pkg, 'node_modules'), 'nested');
    kitPackage(prefix, 'hoisted');
    const root = packageRoot(url, '@neusym/builder');
    assert.equal(root, pkg);
    const work = emptyWorkspace('work-global');
    assert.deepEqual(loadKitCatalog(work, [root]).kits.map((k) => k.id).sort(), ['hoisted', 'nested']);
    // The loader resolves the same kits from the same root, so what the board offers plans.
    assert.ok(resolvePackagePath('@neusym/kit-nested', 'kit.json', work, [root]));
    assert.ok(resolvePackagePath('@neusym/kit-hoisted', 'kit.json', work, [root]));
    // The fixed `../../../..` the bin used lands on the prefix's node_modules, where the catalog
    // looked for node_modules/@neusym again and found no kit.
    const fixed = fileURLToPath(new URL('../../../..', url));
    assert.equal(fixed.replace(/\/$/, ''), prefix);
    assert.equal(existsSync(join(fixed, 'node_modules', '@neusym')), false);
  });

  it('in a project install: node_modules/@neusym/builder, and the env folder beside its dist', () => {
    const project = join(tmp, 'project');
    const url = builderPackage(join(project, 'node_modules', '@neusym', 'builder'));
    kitPackage(join(project, 'node_modules'), 'beta');
    const root = packageRoot(url, '@neusym/builder');
    assert.equal(root, join(project, 'node_modules', '@neusym', 'builder'));
    assert.deepEqual(loadKitCatalog(emptyWorkspace('work-project'), [root]).kits.map((k) => k.id), ['beta']);
    assert.ok(realpathSync(join(root, 'env', 'api', 'workspace.yaml')));
  });
});
