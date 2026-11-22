import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { buildDockerRunArgs, createDockerRunnerEngine } from '../src/index.js';

describe('@nsym/engine-runner-docker (hardened offline container flags & patch extraction)', () => {
  it('constructs hardened offline docker run flags with --network=none, --cap-drop=ALL, --read-only, and explicit env only', () => {
    const args = buildDockerRunArgs({
      workDir: '/tmp/ws',
      network: 'none',
      runtime: 'runsc',
      image: 'node:22-alpine',
      command: 'node',
      args: ['-e', 'console.log(1)'],
      env: { FOO: 'bar' },
    });
    assert.ok(args.includes('--rm'));
    assert.ok(args.includes('--cap-drop=ALL'));
    assert.ok(args.includes('--security-opt=no-new-privileges'));
    assert.ok(args.includes('--read-only'));
    assert.equal(args[args.indexOf('--network') + 1], 'none');
    assert.equal(args[args.indexOf('--runtime') + 1], 'runsc');
    assert.equal(args[args.indexOf('-e') + 1], 'FOO=bar');

    // Reject option injection in image name or invalid env key
    assert.throws(
      () =>
        buildDockerRunArgs({
          workDir: '/tmp/ws',
          network: 'none',
          image: '--privileged',
          command: 'node',
          args: [],
        }),
      /invalid docker image/i
    );
    assert.throws(
      () =>
        buildDockerRunArgs({
          workDir: '/tmp/ws',
          network: 'none',
          image: 'node:22-alpine',
          command: 'node',
          args: [],
          env: { 'BAD=KEY': '1' },
        }),
      /invalid runner environment/i
    );
  });

  it('materializes workspace, invokes hardened docker command, extracts patches, and rejects path traversal', async () => {
    const capturedArgs: string[][] = [];
    const runner = createDockerRunnerEngine({
      network: 'none',
      execFn: async (dockerArgs, { workDir }) => {
        capturedArgs.push([...dockerArgs]);
        writeFileSync(join(workDir, 'result.txt'), 'computed-offline', 'utf8');
        return {
          exitCode: 0,
          stdout: 'done\n',
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
        };
      },
    });

    await assert.rejects(
      () => runner.exec({ command: 'node', files: { '../host.txt': 'escape' } }),
      /unsafe/i
    );

    const res = await runner.exec({
      command: 'node',
      args: ['script.js'],
      files: { 'script.js': 'console.log("hi")' },
      extractPatch: true,
    });
    assert.equal(res.exitCode, 0);
    assert.equal(capturedArgs.length, 1);
    assert.ok(capturedArgs[0]?.includes('--cap-drop=ALL'));
    assert.equal(capturedArgs[0]?.[capturedArgs[0].indexOf('--network') + 1], 'none');
    assert.ok(res.patches?.some((p) => p.path === 'result.txt' && p.kind === 'added' && p.content === 'computed-offline'));
  });
});
