import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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
});
