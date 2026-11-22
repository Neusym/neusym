import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildRunnerContractCases } from '@nsym/contract-runner';
import { createProcessRunnerEngine } from '../src/index.js';

describe('@nsym/engine-runner-process (runner@1 contract)', () => {
  for (const tc of buildRunnerContractCases(() => ({
    runner: createProcessRunnerEngine({ testOnly: true }),
  }))) {
    it(tc.name, async () => {
      await tc.run();
    });
  }

  it('refuses testOnly: false and bounds captured output bytes', async () => {
    assert.throws(() => createProcessRunnerEngine({ testOnly: false }), /test-only/i);

    const runner = createProcessRunnerEngine({ testOnly: true });
    const res = await runner.exec({
      command: process.execPath,
      args: ['-e', 'process.stdout.write("x".repeat(500))'],
      maxOutputBytes: 64,
    });
    assert.equal(res.exitCode, 0);
    assert.equal(res.stdout.length, 64);
    assert.equal(res.stdoutTruncated, true);

    // Symlink inside workspace must NOT be followed during extractPatch
    const symRes = await runner.exec({
      command: process.execPath,
      args: [
        '-e',
        'const fs=require("node:fs"); fs.symlinkSync("/etc/hosts", "leak.txt"); fs.writeFileSync("real.txt", "safe");',
      ],
      extractPatch: true,
    });
    assert.equal(symRes.exitCode, 0);
    assert.ok(symRes.patches?.some((p) => p.path === 'real.txt' && p.content === 'safe'));
    assert.ok(!symRes.patches?.some((p) => p.path === 'leak.txt'), 'symlink must never be extracted into patches');
  });
});
