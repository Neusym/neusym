import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';

// The reference environment (examples/unattended-environment) runs end to end with its one command:
// three workspaces on one store, work submitted through admission, agents named by name, a review,
// an approval decided by a rule, and notices kept in files, with no person and no network.

// Compiled to scenarios/dist/test.
const repoRoot = resolve(import.meta.dirname, '../../..');

describe('examples/unattended-environment', () => {
  it('runs from submission to publication with no person involved', async () => {
    const { stdout } = await promisify(execFile)(process.execPath, [resolve(repoRoot, 'examples/unattended-environment/run.mjs')], {
      cwd: repoRoot,
      timeout: 180_000,
    });
    assert.doesNotMatch(stdout, /^FAIL/m, stdout);
    assert.match(stdout, /unattended environment: done, with no person involved/);
    assert.match(stdout, /approved by the rule, not a person: rule:publish-admitted-notes/);
  });
});
