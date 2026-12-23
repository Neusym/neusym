import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { buildRunnerContractCases } from '@neusym/contract-runner';
import {
  assertSafeDockerNetwork,
  buildDockerRunArgs,
  createDockerRunnerDriver,
  newContainerName,
  removeStoppedContainer,
  writeDockerEnvFile,
} from '../src/index.js';
import { probeDockerSuite, withLoadTolerantTimeouts } from '../src/testing.js';

/** Whether a Docker daemon and `node:22-alpine` image are available for the live runner@1 suite. */
const dockerSuite = probeDockerSuite('node:22-alpine', 'Docker runner@1 contract suite');

// contract review #27: the docker runner is held to the same runner@1 suite as the process runner,
// running node inside the image, wherever a Docker daemon is available.
describe('@neusym/driver-runner-docker (runner@1 contract on a real daemon)', { skip: dockerSuite.available ? false : dockerSuite.skipReason }, () => {
  for (const tc of buildRunnerContractCases(() => ({
    runner: withLoadTolerantTimeouts(
      createDockerRunnerDriver({ network: 'none', defaultImage: 'node:22-alpine', allowedImages: ['node:22-alpine'] })
    ),
    nodeCommand: 'node',
    image: 'node:22-alpine',
  }))) {
    it(tc.name, async () => {
      await tc.run();
    });
  }
});

describe('@neusym/driver-runner-docker (hardened offline container flags & patch extraction)', () => {
  it('constructs hardened offline docker run flags with --network=none, --cap-drop=ALL, --read-only, and explicit env only', () => {
    const args = buildDockerRunArgs({
      workDir: '/tmp/ws',
      network: 'none',
      runtime: 'runsc',
      image: 'node:22-alpine',
      command: 'node',
      args: ['-e', 'console.log(1)'],
      envFile: '/private/env-dir/env',
    });
    assert.ok(args.includes('--rm'));
    assert.ok(args.includes('--cap-drop=ALL'));
    assert.ok(args.includes('--security-opt=no-new-privileges'));
    assert.ok(args.includes('--read-only'));
    assert.equal(args[args.indexOf('--network') + 1], 'none');
    assert.equal(args[args.indexOf('--runtime') + 1], 'runsc');
    // The env comes in through a private file: no -e, no values on the command line.
    assert.equal(args[args.indexOf('--env-file') + 1], '/private/env-dir/env');
    assert.ok(!args.includes('-e') || args.indexOf('-e') > args.indexOf('node:22-alpine'), 'no docker -e flag');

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
    assert.throws(() => writeDockerEnvFile({ 'BAD=KEY': '1' }), /invalid runner environment/i);
    assert.throws(() => writeDockerEnvFile({ MULTI: 'a\nb' }), /line break/i);
  });

  it('names each container uniquely on a shared daemon, not by pid and counter alone', () => {
    const names = [newContainerName('run'), newContainerName('run'), newContainerName('ses')];
    for (const name of names) assert.match(name, /^neusym-(run|ses)-\d+-\d+-[0-9a-f]{8}$/);
    assert.equal(new Set(names).size, 3);
    // Another worker with the same pid and counter still picks a different name.
    const [a, b] = [newContainerName('run'), newContainerName('run')].map((n) => n.split('-').at(-1));
    assert.notEqual(a, b);
  });

  it('writes the env to a private 0600 file in a 0700 folder, and removes it on cleanup', () => {
    const f = writeDockerEnvFile({ FOO: 'bar', API_KEY: 'sk-secret value=with spaces' });
    try {
      assert.ok(f.path);
      assert.equal(statSync(f.path).mode & 0o777, 0o600);
      assert.equal(statSync(dirname(f.path)).mode & 0o777, 0o700);
      assert.equal(readFileSync(f.path, 'utf8'), 'FOO=bar\nAPI_KEY=sk-secret value=with spaces\n');
    } finally {
      f.cleanup();
    }
    assert.equal(existsSync(f.path), false);
    assert.equal(writeDockerEnvFile({}).path, undefined, 'no env, no file');
  });

  it("refuses a docker run that never ran its command (daemon down, image missing) instead of returning exit 125", async () => {
    const answers: { exitCode: number; stderr: string }[] = [];
    const runner = createDockerRunnerDriver({
      network: 'none',
      execFn: async () => {
        const next = answers.shift()!;
        return { ...next, stdout: '', stdoutTruncated: false, stderrTruncated: false, timedOut: false };
      },
    });
    const codeOf = (e: unknown) => (e as { code?: unknown }).code;

    answers.push({ exitCode: 125, stderr: 'docker: Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?\n' });
    await assert.rejects(() => runner.exec({ command: 'npm', args: ['test'] }), (e) => codeOf(e) === 'RUNNER_UNAVAILABLE');

    answers.push({
      exitCode: 125,
      stderr: "Unable to find image 'node:22-alpine' locally\ndocker: Error response from daemon: Get \"https://registry-1.docker.io/v2/\": dial tcp: lookup registry-1.docker.io: no such host.\n",
    });
    await assert.rejects(() => runner.exec({ command: 'npm', args: ['test'] }), (e) => codeOf(e) === 'RUNNER_IMAGE_UNAVAILABLE');

    // A command that exits 125 itself is its own result.
    answers.push({ exitCode: 125, stderr: 'bisect: skip this revision\n' });
    assert.equal((await runner.exec({ command: 'sh', args: ['-c', 'exit 125'] })).exitCode, 125);
    // And any other exit code is the command's, whatever it printed.
    answers.push({ exitCode: 1, stderr: 'Cannot connect to the Docker daemon (a test that prints it)\n' });
    assert.equal((await runner.exec({ command: 'npm', args: ['test'] })).exitCode, 1);
  });

  it('refuses a session command whose container never started, and the session stays usable', async () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-docker-start-fail-'));
    try {
      const baseDir = join(root, 'base');
      mkdirSync(baseDir);
      writeFileSync(join(baseDir, 'a.txt'), 'a', 'utf8');
      let daemonUp = false;
      const runner = createDockerRunnerDriver({
        network: 'none',
        defaultImage: 'node:22-alpine',
        allowedMountRoots: [root],
        sessionRootDir: join(root, 'sessions'),
        execFn: async () =>
          daemonUp
            ? { exitCode: 0, stdout: 'ok', stderr: '', stdoutTruncated: false, stderrTruncated: false, timedOut: false }
            : {
                exitCode: 125,
                stdout: '',
                stderr: 'docker: error during connect: Head "http://%2Fvar%2Frun%2Fdocker.sock/_ping": dial unix /var/run/docker.sock: connect: no such file or directory.\n',
                stdoutTruncated: false,
                stderrTruncated: false,
                timedOut: false,
              },
      });
      const handle = await runner.openSession!({ tenantId: 't1', sessionKey: 'k', claimEpoch: 1, baseDir });
      const run = () => runner.execInSession!({ tenantId: 't1', sessionId: handle.sessionId, claimEpoch: 1, command: 'npm', args: ['test'] });
      await assert.rejects(run, (e) => (e as { code?: unknown }).code === 'RUNNER_UNAVAILABLE');
      daemonUp = true;
      assert.equal((await run()).exitCode, 0, 'the session is not left busy');
      await runner.closeSession!({ tenantId: 't1', sessionId: handle.sessionId, claimEpoch: 1 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('materializes workspace, invokes hardened docker command, extracts patches, and rejects path traversal', async () => {
    const capturedArgs: string[][] = [];
    const runner = createDockerRunnerDriver({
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
    const tmpRoot = mkdtempSync(join(tmpdir(), 'neusym-docker-ws-'));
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
      const runner = createDockerRunnerDriver({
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
      const unrooted = createDockerRunnerDriver({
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

  const ok = (timedOut = false) => ({
    exitCode: timedOut ? null : 0,
    stdout: '',
    stderr: '',
    stdoutTruncated: false,
    stderrTruncated: false,
    timedOut,
  });

  it('review #35: never extracts patches from a timed-out run', async () => {
    const runner = createDockerRunnerDriver({
      execFn: async (_args, { workDir }) => {
        writeFileSync(join(workDir, 'half-written.txt'), 'partial', 'utf8');
        return ok(true);
      },
    });
    const res = await runner.exec({ command: 'node', extractPatch: true });
    assert.equal(res.timedOut, true);
    assert.equal(res.patches, undefined);
  });

  it('stops a one-shot run on its caller\'s signal, never starts one already aborted, and reports no patches', async () => {
    let calls = 0;
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const runner = createDockerRunnerDriver({
      // Stands in for the docker CLI: writes into the tree, then runs until its signal aborts.
      execFn: (_args, { workDir, signal }) => {
        calls++;
        writeFileSync(join(workDir, 'half-written.txt'), 'partial', 'utf8');
        started();
        return new Promise((resolve) => {
          signal?.addEventListener('abort', () => resolve({ ...ok(), exitCode: null }), { once: true });
        });
      },
    });

    const aborted = new AbortController();
    aborted.abort();
    const notStarted = await runner.exec({ command: 'node', extractPatch: true, signal: aborted.signal });
    assert.equal(calls, 0, 'the container started although the signal was aborted');
    assert.equal(notStarted.exitCode, null);
    assert.equal(notStarted.timedOut, false);

    const stop = new AbortController();
    const run = runner.exec({ command: 'node', extractPatch: true, signal: stop.signal });
    await running;
    stop.abort();
    const stopped = await run;
    assert.equal(calls, 1);
    assert.equal(stopped.exitCode, null);
    assert.equal(stopped.timedOut, false);
    assert.equal(stopped.patches, undefined, 'a stopped run reported the patches of its half-written tree');
  });

  it('review #35: a timed-out run returns only after its container is removed', async () => {
    const binDir = mkdtempSync(join(tmpdir(), 'neusym-fake-docker-'));
    const marker = join(binDir, 'removed');
    const savedPath = process.env.PATH;
    // `run` hangs until killed; `ps` lists its container; `rm -f` takes a moment, then records that
    // the container is gone.
    writeFileSync(
      join(binDir, 'docker'),
      `#!/bin/sh\nif [ "$1" = "ps" ]; then echo abc123; exit 0; fi\nif [ "$1" = "rm" ]; then sleep 0.4; touch "${marker}"; exit 0; fi\nexec sleep 30\n`,
      { mode: 0o755 }
    );
    try {
      process.env.PATH = `${binDir}:${savedPath ?? ''}`;
      const runner = createDockerRunnerDriver();
      const res = await runner.exec({ command: 'node', timeoutMs: 100, extractPatch: true });
      assert.equal(res.timedOut, true);
      assert.equal(existsSync(marker), true, 'exec returned before the container was removed');
      assert.equal(res.patches, undefined);
    } finally {
      process.env.PATH = savedPath;
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  it('a killed session process reports done, and frees its session, only after its container is removed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-fake-docker-ses-'));
    const binDir = join(root, 'bin');
    const baseDir = join(root, 'base');
    const marker = join(root, 'removed');
    mkdirSync(binDir);
    mkdirSync(baseDir);
    const savedPath = process.env.PATH;
    // `info` answers at once (rootful), `ps` lists nothing, `run` hangs until killed, and `rm -f`
    // takes a moment before it records that the container is gone.
    writeFileSync(
      join(binDir, 'docker'),
      `#!/bin/sh\ncase "$1" in\n  info) echo '{}'; exit 0 ;;\n  ps) exit 0 ;;\n  rm) sleep 0.4; touch "${marker}"; exit 0 ;;\nesac\nexec sleep 30\n`,
      { mode: 0o755 }
    );
    try {
      process.env.PATH = `${binDir}:${savedPath ?? ''}`;
      const runner = createDockerRunnerDriver({ sessionRootDir: join(root, 'sessions'), allowedMountRoots: [root] });
      const h = await runner.openSession!({ tenantId: 't1', sessionKey: 'k', claimEpoch: 1, baseDir });
      const call = { tenantId: 't1', sessionId: h.sessionId, claimEpoch: 1 };
      const proc = await runner.spawnInSession!({ ...call, command: 'node' });
      // The work tree is mounted at /workspace: the folder as the containerized process sees it.
      assert.equal(proc.cwd, '/workspace');
      proc.kill();
      const res = await proc.done;
      assert.equal(res.exitCode, null);
      assert.equal(existsSync(marker), true, 'done came before the container was removed');
      await runner.closeSession!(call);
    } finally {
      process.env.PATH = savedPath;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('review #36: an oversized file is reported as truncated without being read', async () => {
    const runner = createDockerRunnerDriver({
      maxPatchFileBytes: 16,
      execFn: async (_args, { workDir }) => {
        // Past what readFileSync can load at all; sparse, so it costs no disk.
        const big = join(workDir, 'huge.bin');
        writeFileSync(big, '');
        truncateSync(big, 2 ** 31 + 1);
        // A changed oversized baseline file is hashed in chunks and reported as truncated;
        // kept.txt (oversized, unchanged) must not be.
        writeFileSync(join(workDir, 'edited.txt'), 'z'.repeat(64), 'utf8');
        writeFileSync(join(workDir, 'small.txt'), 'ok', 'utf8');
        return ok();
      },
    });
    const res = await runner.exec({
      command: 'node',
      files: { 'kept.txt': 'x'.repeat(64), 'edited.txt': 'y'.repeat(64) },
      extractPatch: true,
    });
    assert.deepEqual(
      res.patches?.map((p) => `${p.kind}:${p.path}`),
      ['added:small.txt']
    );
    assert.equal(res.patchesTruncated, true);

    const unchanged = await createDockerRunnerDriver({
      maxPatchFileBytes: 16,
      execFn: async () => ok(),
    }).exec({ command: 'node', files: { 'kept.txt': 'x'.repeat(64) }, extractPatch: true });
    assert.deepEqual(unchanged.patches, []);
    assert.equal(unchanged.patchesTruncated, undefined);
  });

  it('joins none, bridge, or a user-defined network by name, and refuses host and container networks', () => {
    const base = { workDir: '/tmp/ws', image: 'node:22-alpine', command: 'node', args: [] as string[] };
    for (const network of ['none', 'bridge', 'neusym-egress', 'agents_internal.1']) {
      const args = buildDockerRunArgs({ ...base, network });
      assert.equal(args[args.indexOf('--network') + 1], network);
    }
    for (const network of ['host', 'default', 'container:abc123', '--privileged', '', 'a b']) {
      assert.throws(() => buildDockerRunArgs({ ...base, network }), /is not allowed/, network);
      assert.throws(() => assertSafeDockerNetwork(network), /is not allowed/, network);
    }
  });

  it('hands a command its env through --env-file only, never argv or the docker CLI environment, and removes the file after', async () => {
    let seenArgs: readonly string[] = [];
    let fileDuringRun = '';
    let envPath = '';
    const runner = createDockerRunnerDriver({
      execFn: async (args) => {
        seenArgs = args;
        envPath = args[args.indexOf('--env-file') + 1]!;
        fileDuringRun = readFileSync(envPath, 'utf8');
        return ok();
      },
    });
    await runner.exec({ command: 'node', env: { AGENT_API_KEY: 'sk-live-123', HTTPS_PROXY: 'http://proxy:3128' } });
    assert.ok(!seenArgs.some((a) => a.includes('sk-live-123') || a.includes('proxy:3128')), 'no value on the command line');
    assert.equal(fileDuringRun, 'AGENT_API_KEY=sk-live-123\nHTTPS_PROXY=http://proxy:3128\n');
    assert.equal(existsSync(envPath), false, 'the env file is gone once the command ended');
  });

  it('close() stops every command the driver has running and returns once their containers are removed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-fake-docker-close-'));
    const binDir = join(root, 'bin');
    const baseDir = join(root, 'base');
    const log = join(root, 'docker.log');
    mkdirSync(binDir);
    mkdirSync(baseDir);
    writeFileSync(log, '', 'utf8');
    const savedPath = process.env.PATH;
    // `run` hangs until killed; `rm -f <name>` takes a moment, then logs the removal.
    writeFileSync(
      join(binDir, 'docker'),
      [
        '#!/bin/sh',
        `printf '%s\\n' "$1 $3" >> "${log}"`,
        'case "$1" in',
        `  info) echo '{}'; exit 0 ;;`,
        '  ps) exit 0 ;;',
        `  rm) sleep 0.3; printf 'removed %s\\n' "$3" >> "${log}"; exit 0 ;;`,
        'esac',
        'exec sleep 30',
        '',
      ].join('\n'),
      { mode: 0o755 }
    );
    try {
      process.env.PATH = `${binDir}:${savedPath ?? ''}`;
      const runner = createDockerRunnerDriver({ sessionRootDir: join(root, 'sessions'), allowedMountRoots: [root] });
      const h1 = await runner.openSession!({ tenantId: 't1', sessionKey: 'one', claimEpoch: 1, baseDir });
      const h2 = await runner.openSession!({ tenantId: 't1', sessionKey: 'two', claimEpoch: 1, baseDir });
      const oneShot = runner.exec({ command: 'node', timeoutMs: 60_000 });
      const sessionCommand = runner.execInSession!({
        tenantId: 't1',
        sessionId: h1.sessionId,
        claimEpoch: 1,
        command: 'node',
        timeoutMs: 60_000,
      });
      const proc = await runner.spawnInSession!({
        tenantId: 't1',
        sessionId: h2.sessionId,
        claimEpoch: 1,
        command: 'node',
        timeoutMs: 60_000,
      });
      const runsStarted = () => readFileSync(log, 'utf8').split('\n').filter((l) => l.startsWith('run ')).length;
      for (let i = 0; i < 200 && runsStarted() < 3; i++) await new Promise((r) => setTimeout(r, 10));
      assert.equal(runsStarted(), 3);

      await runner.close!();
      const removed = readFileSync(log, 'utf8')
        .split('\n')
        .filter((l) => l.startsWith('removed '))
        .map((l) => l.slice('removed '.length).replace(/-\d+-[0-9a-f]{8}$/, ''));
      assert.deepEqual(removed.sort(), [`neusym-run-${process.pid}`, `neusym-ses-${process.pid}`, `neusym-ses-${process.pid}`]);
      assert.equal((await oneShot).exitCode, null);
      assert.equal((await sessionCommand).exitCode, null);
      assert.equal((await proc.done).timedOut, false);
    } finally {
      process.env.PATH = savedPath;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('removes a container whose creation finished after its command was stopped', async () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-fake-docker-late-'));
    const binDir = join(root, 'bin');
    const log = join(root, 'docker.log');
    const created = join(root, 'created');
    mkdirSync(binDir);
    writeFileSync(log, '', 'utf8');
    const savedPath = process.env.PATH;
    // `run` hangs until killed. When the stop comes, `ps` does not list the container yet (the daemon
    // is still creating it) and `rm -f` finds nothing (exiting 0, as Docker does); then the container
    // exists, `ps` lists it, and the next `rm -f` removes it.
    writeFileSync(
      join(binDir, 'docker'),
      [
        '#!/bin/sh',
        `printf '%s\\n' "$1" >> "${log}"`,
        'case "$1" in',
        `  info) echo '{}'; exit 0 ;;`,
        `  ps) if [ -f "${created}" ]; then echo abc123; fi; exit 0 ;;`,
        `  rm) if [ -f "${created}" ]; then printf 'removed\\n' >> "${log}"; exit 0; fi; : > "${created}"; exit 0 ;;`,
        'esac',
        'exec sleep 30',
        '',
      ].join('\n'),
      { mode: 0o755 }
    );
    try {
      process.env.PATH = `${binDir}:${savedPath ?? ''}`;
      const runner = createDockerRunnerDriver({});
      const res = await runner.exec({ command: 'node', timeoutMs: 200 });
      assert.equal(res.timedOut, true);
      const calls = readFileSync(log, 'utf8').split('\n').filter((l) => l.length > 0 && l !== 'info' && l !== 'run');
      assert.deepEqual(calls, ['ps', 'rm', 'ps', 'rm', 'removed']);
    } finally {
      process.env.PATH = savedPath;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps looking for a container while the daemon gives no answer, and not when it is down', async () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-fake-docker-hung-'));
    const log = join(root, 'docker.log');
    const savedPath = process.env.PATH;
    const script = (name: string, ps: string): string => {
      const binDir = join(root, name);
      mkdirSync(binDir);
      writeFileSync(
        join(binDir, 'docker'),
        ['#!/bin/sh', `printf '%s\\n' "$1" >> "${log}"`, `calls=$(grep -c "^$1$" "${log}")`, 'case "$1" in', `  ps) ${ps} ;;`, 'esac', 'exit 0', ''].join('\n'),
        { mode: 0o755 }
      );
      // The system may take its time over a new file's first run: that is not the daemon's answer.
      execFileSync(join(binDir, 'docker'), ['info']);
      writeFileSync(log, '', 'utf8');
      return binDir;
    };
    const calls = (): string[] => readFileSync(log, 'utf8').split('\n').filter((l) => l.length > 0);
    try {
      // The first two `ps` hang, the third lists the container the daemon created meanwhile.
      process.env.PATH = `${script('hung', 'if [ "$calls" -lt 3 ]; then exec sleep 30; fi; echo abc123')}:${savedPath ?? ''}`;
      await removeStoppedContainer('neusym-late', 1_500);
      assert.deepEqual(calls(), ['ps', 'rm', 'ps', 'ps', 'rm']);
      // A daemon that is down fails at once: one removal, no waiting.
      process.env.PATH = `${script('down', 'exit 1')}:${savedPath ?? ''}`;
      await removeStoppedContainer('neusym-late', 1_500);
      assert.deepEqual(calls(), ['ps', 'rm']);
    } finally {
      process.env.PATH = savedPath;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('removes the env file of a session process that never starts', async () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-env-leak-'));
    const envTmp = join(root, 'tmp');
    const baseDir = join(root, 'base');
    mkdirSync(envTmp);
    mkdirSync(baseDir);
    const savedTmp = process.env.TMPDIR;
    const restoreTmp = (): void => {
      if (savedTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = savedTmp;
    };
    try {
      // A limit buildDockerRunArgs refuses, and an argument spawn refuses: both after the env file is written.
      const badLimits = createDockerRunnerDriver({
        memory: 'lots',
        sessionRootDir: join(root, 'sessions'),
        allowedMountRoots: [root],
        execFn: async () => ok(),
      });
      const runner = createDockerRunnerDriver({
        sessionRootDir: join(root, 'sessions'),
        allowedMountRoots: [root],
        execFn: async () => ok(),
      });
      const h = await runner.openSession!({ tenantId: 't1', sessionKey: 'k', claimEpoch: 1, baseDir });
      const call = { tenantId: 't1', sessionId: h.sessionId, claimEpoch: 1, env: { TOKEN: 'secret' } };
      process.env.TMPDIR = envTmp;
      await assert.rejects(badLimits.spawnInSession!({ ...call, command: 'node' }), /memory limit/);
      await assert.rejects(runner.spawnInSession!({ ...call, command: 'node', args: ['a\0b'] }), /null bytes/);
      restoreTmp();
      assert.deepEqual(readdirSync(envTmp), [], 'no env file (with its secret) was left behind');
    } finally {
      restoreTmp();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('review #43: a non-finite output limit falls back to the default instead of disabling it', async () => {
    const seen: number[] = [];
    const runner = createDockerRunnerDriver({
      execFn: async (_args, { maxOutputBytes, timeoutMs }) => {
        seen.push(maxOutputBytes, timeoutMs);
        return ok();
      },
    });
    await runner.exec({ command: 'node', maxOutputBytes: Number.NaN, timeoutMs: Number.NaN });
    assert.ok(seen.every((n) => Number.isFinite(n) && n > 0), `limits passed: ${seen.join(', ')}`);
  });

  it('review #40: runs as the host user on a rootful daemon and as the image user on a rootless one', async () => {
    let probes = 0;
    const argsFor = async (user?: string, rootless?: boolean) => {
      let captured: readonly string[] = [];
      const driver = createDockerRunnerDriver({
        ...(user !== undefined ? { user } : {}),
        ...(rootless !== undefined
          ? {
              detectRootless: async () => {
                probes++;
                return rootless;
              },
            }
          : {}),
        execFn: async (dockerArgs) => {
          captured = dockerArgs;
          return ok();
        },
      });
      await driver.exec({ command: 'node' });
      await driver.exec({ command: 'node' });
      const at = captured.indexOf('--user');
      return at >= 0 ? captured[at + 1] : undefined;
    };
    const hostUser =
      typeof process.getuid === 'function' && typeof process.getgid === 'function'
        ? `${process.getuid()}:${process.getgid()}`
        : undefined;
    const expectedAutoUser =
      hostUser !== undefined && (hostUser === '0' || hostUser.startsWith('0:')) ? '65534:65534' : hostUser;
    // auto: the host's non-root user unless the daemon is rootless (asked once per driver).
    assert.equal(await argsFor(), expectedAutoUser);
    assert.equal(await argsFor(undefined, false), expectedAutoUser);
    assert.equal(await argsFor('auto', true), undefined);
    assert.equal(probes, hostUser === undefined ? 0 : 2);
    // Explicit choices never ask.
    assert.equal(await argsFor('host', true), hostUser);
    assert.equal(await argsFor('image', false), undefined);
    assert.equal(await argsFor('1234:5678', true), '1234:5678');
    assert.equal(probes, hostUser === undefined ? 0 : 2);
    await assert.rejects(argsFor('root; rm -rf /'), /Invalid Docker user/);
  });

  it('falls back to non-root 65534:65534 under user: "auto" when host process runs as UID 0 on a rootful daemon', async () => {
    let rootfulArgs: readonly string[] = [];
    const rootful = createDockerRunnerDriver({
      user: 'auto',
      hostUser: '0:0',
      detectRootless: async () => false,
      execFn: async (dockerArgs) => {
        rootfulArgs = dockerArgs;
        return ok();
      },
    });
    await rootful.exec({ command: 'node' });
    const rootfulIdx = rootfulArgs.indexOf('--user');
    assert.ok(rootfulIdx >= 0, 'rootful UID 0 host must still pass --user');
    assert.equal(rootfulArgs[rootfulIdx + 1], '65534:65534');

    let rootlessArgs: readonly string[] = [];
    const rootless = createDockerRunnerDriver({
      user: 'auto',
      hostUser: '0:0',
      detectRootless: async () => true,
      execFn: async (dockerArgs) => {
        rootlessArgs = dockerArgs;
        return ok();
      },
    });
    await rootless.exec({ command: 'node' });
    assert.equal(rootlessArgs.includes('--user'), false, 'rootless daemon delegates to mapped image user');
  });
});
