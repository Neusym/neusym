import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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

  it('configures custom limits, cwd, mounts, allowedImages, workspace snapshotting, secret exclusion, and patch truncation', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'nsym-docker-ws-'));
    try {
      const allowedRoot = join(tmpRoot, 'allowed');
      const outsideRoot = join(tmpRoot, 'outside');
      const repoDir = join(allowedRoot, 'repo-a');
      const cacheDir = join(allowedRoot, 'pkg-cache');
      mkdirSync(join(repoDir, 'packages', 'core'), { recursive: true });
      mkdirSync(join(repoDir, '.git'), { recursive: true });
      mkdirSync(join(repoDir, 'node_modules', 'dep'), { recursive: true });
      mkdirSync(cacheDir, { recursive: true });
      mkdirSync(outsideRoot, { recursive: true });

      writeFileSync(join(repoDir, 'packages', 'core', 'index.ts'), 'export const v = 1;\n', 'utf8');
      writeFileSync(join(repoDir, 'README.md'), 'unchanged readme\n', 'utf8');
      writeFileSync(join(repoDir, 'remove-me.txt'), 'bye\n', 'utf8');
      writeFileSync(join(repoDir, '.env'), 'SECRET_KEY=must_not_copy\n', 'utf8');
      writeFileSync(join(repoDir, '.env.example'), 'SECRET_KEY=placeholder\n', 'utf8');
      writeFileSync(join(repoDir, 'private.key'), 'PRIVATE_KEY_MATERIAL\n', 'utf8');
      writeFileSync(join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
      writeFileSync(join(repoDir, 'node_modules', 'dep', 'index.js'), 'module.exports = 1;\n', 'utf8');
      symlinkSync('/etc/passwd', join(repoDir, 'host-link.txt'));
      symlinkSync(outsideRoot, join(allowedRoot, 'escape-link'));
      writeFileSync(join(cacheDir, 'tarball.tgz'), 'cached-bytes', 'utf8');

      const seenArgs: string[][] = [];
      const runner = createDockerRunnerEngine({
        network: 'none',
        defaultImage: 'node:22-alpine',
        allowedImages: ['node:22-alpine', 'node:22-bookworm'],
        memory: '1g',
        cpus: 2,
        pidsLimit: 256,
        tmpfsSize: '128m',
        maxTimeoutMs: 180_000,
        maxPatchFileBytes: 40,
        maxPatchTotalBytes: 200,
        allowedMountRoots: [allowedRoot],
        workspaces: {
          'repo-a': {
            baseDir: repoDir,
            image: 'node:22-bookworm',
            mounts: [{ hostPath: cacheDir, target: '/cache/npm', readOnly: true }],
          },
        },
        execFn: async (dockerArgs, { workDir }) => {
          seenArgs.push([...dockerArgs]);
          // Modify one file, delete one file, add one small file and one oversized file (> 40 bytes)
          writeFileSync(join(workDir, 'packages', 'core', 'index.ts'), 'export const v = 2;\n', 'utf8');
          rmSync(join(workDir, 'remove-me.txt'));
          writeFileSync(join(workDir, 'added.txt'), 'ok', 'utf8');
          writeFileSync(join(workDir, 'oversized.txt'), 'Z'.repeat(80), 'utf8');
          return {
            exitCode: 0,
            stdout: 'ok',
            stderr: '',
            stdoutTruncated: false,
            stderrTruncated: false,
            timedOut: false,
          };
        },
      });

      const res = await runner.exec({
        workspace: 'repo-a',
        cwd: 'packages/core',
        files: { 'staged.txt': 'from-overlay' },
        command: 'node',
        args: ['-e', 'console.log(1)'],
        extractPatch: true,
      });
      assert.equal(res.exitCode, 0);
      assert.equal(res.patchesTruncated, true);

      const flags = seenArgs[0]!;
      assert.equal(flags[flags.indexOf('--memory') + 1], '1g');
      assert.equal(flags[flags.indexOf('--cpus') + 1], '2');
      assert.equal(flags[flags.indexOf('--pids-limit') + 1], '256');
      assert.equal(flags[flags.indexOf('--tmpfs') + 1], '/tmp:rw,noexec,nosuid,size=128m');
      assert.equal(flags[flags.indexOf('-w') + 1], '/workspace/packages/core');
      assert.ok(flags.includes('node:22-bookworm'));
      assert.ok(flags.includes(`${cacheDir}:/cache/npm:ro`) || flags.some((a) => a.endsWith(':/cache/npm:ro')));

      // Host repo stays untouched and secrets/symlinks were never copied into workDir
      assert.equal(readFileSync(join(repoDir, 'packages', 'core', 'index.ts'), 'utf8'), 'export const v = 1;\n');
      assert.equal(readFileSync(join(repoDir, 'remove-me.txt'), 'utf8'), 'bye\n');

      // Patch diff contains changed/added/deleted files, includes staged overlay, omits unchanged README.md & .env.example
      assert.deepEqual(
        res.patches?.map((p) => [p.path, p.kind]),
        [
          ['added.txt', 'added'],
          ['packages/core/index.ts', 'modified'],
          ['remove-me.txt', 'deleted'],
          ['staged.txt', 'added'],
        ]
      );

      // Fail-closed security checks
      await assert.rejects(
        () => runner.exec({ workspace: 'repo-a', image: 'python:3.12', command: 'python' }),
        /allowedImages/
      );
      await assert.rejects(
        () => runner.exec({ workspace: 'unknown-ws', command: 'node' }),
        /Unknown sandbox workspace/
      );
      await assert.rejects(
        () => runner.exec({ workspace: 'repo-a', baseDir: repoDir, command: 'node' }),
        /both "workspace" and "baseDir"/
      );
      await assert.rejects(
        () => runner.exec({ baseDir: outsideRoot, command: 'node' }),
        /outside allowedMountRoots/
      );
      await assert.rejects(
        () => runner.exec({ baseDir: join(allowedRoot, 'escape-link'), command: 'node' }),
        /outside allowedMountRoots/
      );
      await assert.rejects(
        () =>
          runner.exec({
            baseDir: repoDir,
            mounts: [{ hostPath: cacheDir, target: 'deps', readOnly: false }],
            command: 'node',
          }),
        /allowWritableMounts/
      );
      await assert.rejects(
        () =>
          runner.exec({
            baseDir: repoDir,
            mounts: [{ hostPath: cacheDir, target: '/etc/evil', readOnly: true }],
            command: 'node',
          }),
        /Unsafe sandbox mount target/
      );
      await assert.rejects(
        () =>
          runner.exec({
            workspace: 'repo-a',
            mounts: [{ hostPath: cacheDir, target: '/cache/npm', readOnly: true }],
            command: 'node',
          }),
        /Duplicate sandbox mount target/
      );

      // Without allowedMountRoots, ad-hoc baseDir fails closed
      const unrooted = createDockerRunnerEngine({
        execFn: async () => ({
          exitCode: 0,
          stdout: '',
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
        }),
      });
      await assert.rejects(
        () => unrooted.exec({ baseDir: repoDir, command: 'node' }),
        /allowedMountRoots/
      );
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
