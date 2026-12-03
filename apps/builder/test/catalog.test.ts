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

describe('kit catalog discovery', () => {
  it('finds a kit in any scope or none, by what the loader resolves, and skips what it would not load', () => {
    const ws = join(tmp, 'third-party');
    const nm = join(ws, 'node_modules');
    kit(join(nm, '@acme', 'weather'), '@acme/weather', 'weather', { license: 'MIT' });
    kit(join(nm, 'neusym-kit-ledger'), 'neusym-kit-ledger', 'ledger', { license: 'BSD-3-Clause' });
    kit(join(nm, '@neusym', 'kit-budget'), '@neusym/kit-budget', 'budget', { license: 'Apache-2.0', ...repo('kits/safety/budget') });
    // Exports that leave kit.json out: the loader cannot read the manifest, so it is no kit.
    kit(join(nm, '@acme', 'hidden'), '@acme/hidden', 'hidden', { exports: { '.': './index.js' } });
    // Installed under another name (an npm alias): a workspace listing either name cannot load it.
    kit(join(nm, 'alias'), '@acme/aliased', 'aliased');
    // A kit.json of some other tool, and one that is not JSON.
    file(join(nm, 'ui-kit', 'package.json'), JSON.stringify({ name: 'ui-kit', version: '1.0.0' }));
    file(join(nm, 'ui-kit', 'kit.json'), JSON.stringify({ id: 'buttons', components: [] }));
    file(join(nm, 'broken', 'package.json'), JSON.stringify({ name: 'broken', version: '1.0.0' }));
    file(join(nm, 'broken', 'kit.json'), '{ not json');
    file(join(nm, 'plain', 'package.json'), JSON.stringify({ name: 'plain', version: '1.0.0' }));
    // A file where a scope folder would be.
    file(join(nm, '@not-a-scope'), '');
    const catalog = loadKitCatalog(ws);
    assert.deepEqual(catalog.kits.map((k) => k.packageName).sort(), ['@acme/weather', '@neusym/kit-budget', 'neusym-kit-ledger']);
    const weather = catalog.bySpec('@acme/weather@1.2.3')!;
    assert.equal(weather.id, 'weather');
    assert.equal(weather.spec, '@acme/weather@1.2.3');
    assert.equal(weather.edition, 'oss');
    assert.equal(weather.section, 'other');
    assert.equal(catalog.byId('ledger')?.spec, 'neusym-kit-ledger@1.2.3');
  });

  it('takes the nearest copy of a package, and the first package with a kit id, as Node resolution would', () => {
    const outer = join(tmp, 'nested');
    const inner = join(outer, 'envs', 'one');
    kit(join(outer, 'node_modules', '@acme', 'weather'), '@acme/weather', 'weather', { version: '1.0.0' });
    kit(join(inner, 'node_modules', '@acme', 'weather'), '@acme/weather', 'weather', { version: '2.0.0' });
    kit(join(outer, 'node_modules', '@other', 'weather'), '@other/weather', 'weather');
    const catalog = loadKitCatalog(inner);
    assert.deepEqual(catalog.kits.map((k) => k.spec), ['@acme/weather@2.0.0']);
  });
});

describe('environment package.json', () => {
  it('asks for the versions installed where the environment was planned, not a fixed one', async () => {
    const { readDraft, withBinding, withKits } = await import('../src/draft.js');
    const { renderPackageJson } = await import('../src/repo.js');
    const ws = join(tmp, 'versions');
    const nm = join(ws, 'node_modules');
    kit(join(nm, '@neusym', 'kit-tasks'), '@neusym/kit-tasks', 'tasks', { license: 'Apache-2.0' });
    const plain = (name: string, version: string) => file(join(nm, name, 'package.json'), JSON.stringify({ name, version }));
    plain('@neusym/cli', '2.3.4');
    plain('@neusym/profiles', '2.3.1');
    plain('@neusym/driver-store-memory', '2.0.0');
    plain('@neusym/driver-model-claude-cli', '0.4.2');
    const catalog = loadKitCatalog(ws);
    assert.equal(catalog.versionOf('@neusym/cli'), '2.3.4');
    assert.equal(catalog.versionOf('@neusym/kit-tasks'), '1.2.3');
    assert.equal(catalog.versionOf('@neusym/not-here'), undefined);
    let draft = withKits(readDraft(join(ws, 'env')), catalog, ['tasks']);
    draft = withBinding(draft, 'model', { driver: '@neusym/driver-model-claude-cli' });
    draft = withBinding(draft, 'mcp-transport', { driver: '@neusym/driver-mcp-transport-gone@1.0.0' });
    const plan = { ok: true, level: 'review', profile: 'test', kits: ['tasks'], drivers: { store: 'store-memory' } } as const;
    const deps = (JSON.parse(renderPackageJson(draft, catalog, plan, {})) as { dependencies: Record<string, string> }).dependencies;
    assert.deepEqual(deps, {
      '@neusym/cli': '^2.3.4',
      '@neusym/driver-mcp-transport-gone': '*',
      '@neusym/driver-model-claude-cli': '^0.4.2',
      '@neusym/driver-store-memory': '^2.0.0',
      '@neusym/kit-tasks': '^1.2.3',
      '@neusym/profiles': '^2.3.1',
    });
  });
});
