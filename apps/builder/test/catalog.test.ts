import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { loadKitCatalog } from '../src/catalog.js';

const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'neusym-build-catalog-')));
after(() => rmSync(tmp, { recursive: true, force: true }));

function file(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

/** A kit package in `dir`: package.json (with `extra` fields) exporting its kit.json, and the manifest. */
function kit(dir: string, name: string, id: string, extra: Record<string, unknown> = {}): void {
  file(join(dir, 'package.json'), JSON.stringify({ name, version: '1.2.3', exports: { '.': './index.js', './kit.json': './kit.json' }, ...extra }));
  file(join(dir, 'kit.json'), JSON.stringify({ id, version: '1.2.3', needs: { minLevel: 'review' }, provides: [], requires: [], optional: [] }));
  file(join(dir, 'index.js'), '');
}

const repo = (directory: string) => ({ repository: { type: 'git', url: 'git+https://example.invalid/r.git', directory } });

describe('kit catalog metadata', () => {
  it('reads the section from repository.directory and the edition from the license, wherever the package is installed', () => {
    const nm = join(tmp, 'installed', 'node_modules');
    kit(join(nm, '@neusym', 'kit-guard'), '@neusym/kit-guard', 'guard', { license: 'Apache-2.0', ...repo('kits/safety/guard') });
    // An Enterprise package names a license file and no public directory.
    kit(join(nm, '@neusym', 'kit-planner-pro'), '@neusym/kit-planner-pro', 'planner-pro', { license: 'SEE LICENSE IN LICENSE' });
    const catalog = loadKitCatalog(join(tmp, 'installed'));
    const guard = catalog.byId('guard')!;
    assert.equal(guard.section, 'safety');
    assert.equal(guard.edition, 'oss');
    const pro = catalog.byId('planner-pro')!;
    assert.equal(pro.section, 'other');
    assert.equal(pro.edition, 'ee');
  });

  it('places a kit that names no directory by its checkout folder, linked into node_modules as npm workspaces do', () => {
    const checkout = join(tmp, 'checkout');
    kit(join(checkout, 'kits', 'reasoning', 'solver-x'), '@neusym/kit-solver-x', 'solver-x', { license: 'SEE LICENSE IN LICENSE' });
    mkdirSync(join(checkout, 'node_modules', '@neusym'), { recursive: true });
    symlinkSync(join(checkout, 'kits', 'reasoning', 'solver-x'), join(checkout, 'node_modules', '@neusym', 'kit-solver-x'), 'dir');
    const solver = loadKitCatalog(checkout).byId('solver-x')!;
    assert.equal(solver.section, 'reasoning');
    assert.equal(solver.edition, 'ee');
  });

  it('reads any open-source license as open source, and none, UNLICENSED or a license file as one to agree to', () => {
    const nm = join(tmp, 'licenses', 'node_modules', '@neusym');
    const cases: Record<string, unknown> = { mit: 'MIT', dual: '(MIT OR Apache-2.0)', none: undefined, closed: 'UNLICENSED', file: 'SEE LICENSE IN EULA.txt' };
    for (const [id, license] of Object.entries(cases)) kit(join(nm, `kit-${id}`), `@neusym/kit-${id}`, id, license === undefined ? {} : { license });
    const catalog = loadKitCatalog(join(tmp, 'licenses'));
    assert.deepEqual(
      Object.fromEntries(Object.keys(cases).map((id) => [id, catalog.byId(id)?.edition])),
      { mit: 'oss', dual: 'oss', none: 'ee', closed: 'ee', file: 'ee' }
    );
    // A directory outside kits/<section>/ is no section.
    kit(join(nm, 'kit-elsewhere'), '@neusym/kit-elsewhere', 'elsewhere', { license: 'MIT', ...repo('packages/elsewhere') });
    assert.equal(loadKitCatalog(join(tmp, 'licenses')).byId('elsewhere')?.section, 'other');
  });
});
