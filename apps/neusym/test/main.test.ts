import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../../..', import.meta.url));
const wrapper = fileURLToPath(new URL('../src/main.js', import.meta.url));
const cliBin = fileURLToPath(import.meta.resolve('@neusym/cli'));
const run = (entry: string, args: string[]) => spawnSync(process.execPath, [entry, ...args], { cwd: ROOT, encoding: 'utf8' });

describe('neusym (unscoped bin)', () => {
  it('plans a workspace exactly as the @neusym/cli bin does', () => {
    const args = ['plan', 'examples/demo-product', '--json'];
    const viaWrapper = run(wrapper, args);
    const viaCli = run(cliBin, args);
    assert.equal(viaWrapper.status, 0, viaWrapper.stderr);
    assert.equal(viaWrapper.status, viaCli.status);
    assert.equal(viaWrapper.stdout, viaCli.stdout);
  });

  it('passes the exit code of a failing command through', () => {
    const viaWrapper = run(wrapper, ['plan', 'does-not-exist']);
    const viaCli = run(cliBin, ['plan', 'does-not-exist']);
    assert.notEqual(viaWrapper.status, 0);
    assert.equal(viaWrapper.status, viaCli.status);
  });

  it('installed, with @neusym/cli and its dependencies nested below it, plans a workspace that installs nothing', () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'neusym-bin-')));
    try {
      const ws = join(tmp, 'env');
      mkdirSync(ws, { recursive: true });
      writeFileSync(join(ws, 'workspace.json'), JSON.stringify({ level: 'empty', profile: 'test', kits: [] }));
      // project/node_modules/neusym, with @neusym/cli in its node_modules and the CLI's dependencies
      // in the CLI's own: the profile resolves only from @neusym/cli's package folder.
      const neusymDir = join(tmp, 'project', 'node_modules', 'neusym');
      const cliDir = join(neusymDir, 'node_modules', '@neusym', 'cli');
      const appsDir = join(ROOT, 'apps');
      for (const [from, to] of [
        [join(appsDir, 'neusym'), neusymDir],
        [join(appsDir, 'cli'), cliDir],
      ] as const) {
        mkdirSync(to, { recursive: true });
        cpSync(join(from, 'package.json'), join(to, 'package.json'));
        cpSync(join(from, 'dist', 'src'), join(to, 'dist', 'src'), { recursive: true });
      }
      mkdirSync(join(cliDir, 'node_modules'));
      symlinkSync(join(ROOT, 'node_modules', '@neusym'), join(cliDir, 'node_modules', '@neusym'), 'dir');

      const installed = spawnSync(process.execPath, [join(neusymDir, 'dist', 'src', 'main.js'), 'plan', ws], { cwd: tmp, encoding: 'utf8' });
      assert.equal(installed.status, 0, installed.stderr);
      assert.equal((JSON.parse(installed.stdout) as { profile: string }).profile, 'test');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
