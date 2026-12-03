import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { defaultFallbackRoot } from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');
const cliDir = join(repoRoot, 'apps', 'cli');

/** An environment folder outside any package: it installs nothing, so its profile resolves from the fallback root. */
function bareWorkspace(dir: string): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'workspace.json'), JSON.stringify({ level: 'empty', profile: 'test', kits: [] }));
  return dir;
}

describe('@neusym/cli fallback root (package-root discovery)', () => {
  it("is @neusym/cli's package folder in this checkout", () => {
    assert.equal(defaultFallbackRoot(), realpathSync(cliDir));
  });

  it('the bin plans a workspace that installs nothing, from a checkout and from a nested install', () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'neusym-cli-bin-')));
    try {
      const ws = bareWorkspace(join(tmp, 'env'));
      const plan = (bin: string) => spawnSync(process.execPath, [bin, 'plan', ws], { cwd: tmp, encoding: 'utf8' });

      // The checkout's own bin.
      const fromCheckout = plan(join(cliDir, 'dist', 'src', 'index.js'));
      assert.equal(fromCheckout.status, 0, fromCheckout.stderr);
      assert.equal((JSON.parse(fromCheckout.stdout) as { profile: string }).profile, 'test');

      // Installed with its dependencies nested in its own node_modules (as a package manager does when
      // their versions clash with the project's): counting four folders up from the built file lands on
      // node_modules/@neusym, from which those dependencies cannot be resolved.
      const installed = join(tmp, 'project', 'node_modules', '@neusym', 'cli');
      mkdirSync(join(installed, 'node_modules'), { recursive: true });
      cpSync(join(cliDir, 'package.json'), join(installed, 'package.json'));
      cpSync(join(cliDir, 'dist', 'src'), join(installed, 'dist', 'src'), { recursive: true });
      symlinkSync(join(repoRoot, 'node_modules', '@neusym'), join(installed, 'node_modules', '@neusym'), 'dir');
      const fromInstall = plan(join(installed, 'dist', 'src', 'index.js'));
      assert.equal(fromInstall.status, 0, fromInstall.stderr);
      assert.equal(fromInstall.stdout, fromCheckout.stdout);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
