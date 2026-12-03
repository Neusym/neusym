import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolvePackagePath } from '@neusym/loader';
import { packageRoot } from '../src/package-root.js';

/** Writes `package.json` (and a stub entry) for package `name` in `dir`. */
function writePackage(dir: string, name: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '0.1.0', main: 'index.js' }));
  writeFileSync(join(dir, 'index.js'), 'module.exports = {};\n');
}

/** The server's built entry module inside a package folder, as `import.meta.url` names it. */
function serverModuleUrl(serverDir: string): string {
  const file = join(serverDir, 'dist', 'src', 'index.js');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, '');
  return pathToFileURL(file).href;
}

describe('neusym-server finds the packages a workspace names from its own package folder', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'neusym-server-pkgroot-')));

  it('in a checkout, installed in a project (hoisted) and installed globally (nested)', () => {
    try {
      // A checkout: apps/server, with the workspace packages in the root node_modules.
      const checkout = join(root, 'checkout');
      writePackage(checkout, 'neusym-monorepo');
      writePackage(join(checkout, 'apps', 'server'), '@neusym/server');
      writePackage(join(checkout, 'node_modules', '@neusym', 'kit-tasks'), '@neusym/kit-tasks');
      // A project install: the server's dependencies hoisted beside it.
      const project = join(root, 'project');
      writePackage(project, 'my-environment');
      writePackage(join(project, 'node_modules', '@neusym', 'server'), '@neusym/server');
      writePackage(join(project, 'node_modules', '@neusym', 'kit-tasks'), '@neusym/kit-tasks');
      // A global install: the server's dependencies nested under it.
      const globalServer = join(root, 'global', 'lib', 'node_modules', '@neusym', 'server');
      writePackage(globalServer, '@neusym/server');
      writePackage(join(globalServer, 'node_modules', '@neusym', 'kit-tasks'), '@neusym/kit-tasks');

      const layouts = [
        { serverDir: join(checkout, 'apps', 'server'), kit: join(checkout, 'node_modules', '@neusym', 'kit-tasks') },
        { serverDir: join(project, 'node_modules', '@neusym', 'server'), kit: join(project, 'node_modules', '@neusym', 'kit-tasks') },
        { serverDir: globalServer, kit: join(globalServer, 'node_modules', '@neusym', 'kit-tasks') },
      ];
      const elsewhere = join(root, 'workspace');
      mkdirSync(elsewhere, { recursive: true });
      for (const { serverDir, kit } of layouts) {
        const moduleUrl = serverModuleUrl(serverDir);
        const found = packageRoot(moduleUrl, '@neusym/server');
        assert.equal(found, serverDir);
        // A workspace folder outside the install resolves the kit through the server's folder.
        assert.equal(resolvePackagePath('@neusym/kit-tasks', 'package.json', elsewhere, [found]), join(kit, 'package.json'));
      }

      // The fixed `../../../..` from the module finds the nested kit of a global install nowhere.
      const oldRoot = fileURLToPath(new URL('../../../..', serverModuleUrl(globalServer)));
      assert.throws(() => resolvePackagePath('@neusym/kit-tasks', 'package.json', elsewhere, [oldRoot]), /Could not resolve package/);

      assert.throws(() => packageRoot(serverModuleUrl(join(root, 'loose')), '@neusym/server'), /No package.json named "@neusym\/server"/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('is this package in this checkout', () => {
    const here = packageRoot(import.meta.url, '@neusym/server');
    assert.equal(here, realpathSync(join(import.meta.dirname, '..', '..')));
  });
});
