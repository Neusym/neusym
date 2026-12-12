import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  buildRunnerSessionContractCases,
  CODE_RELAY_SOCKET_NOT_ALLOWED,
  CODE_RELAY_SOCKET_UNAVAILABLE,
  CODE_RUNNER_IMAGE_NOT_ALLOWED,
  CODE_SESSION_BASE_CHANGED,
  CODE_SESSION_SOURCE_INVALID,
  CODE_UNKNOWN_RUNNER_WORKSPACE,
  RUNNER_RELAY_SOCKET_TARGET,
  type RunnerExecResult,
} from '@neusym/contract-runner';
import { applySessionArchiveToDir, type RelaySocketCloseContext } from '@neusym/lib-runner-sessions';
import {
  buildDockerRunArgs,
  createDockerRunnerDriver,
  selectSessionContainersUpToEpoch,
  stopDockerSessionContainers,
} from '../src/index.js';
import { probeDockerSuite, withLoadTolerantTimeouts } from './load-tolerant.js';

const codeOf = (err: unknown): unknown => (err as { code?: unknown } | null)?.code;

const dockerSuite = probeDockerSuite('node:22-alpine', 'Docker runner@1 session suite');

describe('runner sessions: takeover fencing (no Docker needed)', () => {
  const okResult = (exitCode: number | null): RunnerExecResult => ({
    exitCode,
    stdout: '',
    stderr: '',
    stdoutTruncated: false,
    stderrTruncated: false,
    timedOut: false,
    durationMs: 0,
  });

  it('picks only the containers of the stopping epoch and older ones', () => {
    const ps = ['aaa 1', 'bbb 2', 'ccc 3', 'ddd', 'eee junk', ''].join('\n');
    assert.deepEqual(selectSessionContainersUpToEpoch(ps, 2), ['aaa', 'bbb', 'ddd', 'eee']);
    assert.deepEqual(selectSessionContainersUpToEpoch(ps, 0), ['ddd', 'eee']);
  });

  it('stopping a session waits until its containers are gone, not only until docker rm returns', async () => {
    // A fake docker: the container stays listed ("removal in progress") for two more listings after
    // `rm -f`, which returns at once, as it does for a container the daemon is already removing.
    const root = mkdtempSync(join(tmpdir(), 'neusym-ses-stop-wait-'));
    const savedPath = process.env.PATH;
    try {
      const log = join(root, 'calls.log');
      const fake = join(root, 'docker');
      writeFileSync(
        fake,
        [
          '#!/bin/sh',
          `echo "$1" >> '${log}'`,
          'if [ "$1" = ps ]; then',
          `  n=$(grep -c '^ps$' '${log}')`,
          '  if [ "$n" -le 3 ]; then echo "abc 1"; fi',
          'fi',
          'exit 0',
          '',
        ].join('\n'),
        { mode: 0o755 }
      );
      process.env.PATH = `${root}:${savedPath ?? ''}`;
      await stopDockerSessionContainers('ses_x', 1);
      assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['ps', 'rm', 'ps', 'rm', 'ps', 'rm', 'ps']);
    } finally {
      process.env.PATH = savedPath;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('gives openSession refusals codes that say whether a retry can help', async () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-ses-codes-'));
    try {
      const baseDir = join(root, 'base');
      const sockDir = join(root, 'relay');
      mkdirSync(baseDir);
      mkdirSync(sockDir);
      const runner = createDockerRunnerDriver({
        defaultImage: 'node:22-alpine',
        allowedImages: ['node:22-alpine'],
        allowedMountRoots: [baseDir],
        allowedRelaySocketDirs: [sockDir],
        sessionRootDir: join(root, 'sessions'),
        workspaces: { repo: { baseDir } },
        execFn: async () => okResult(0),
      });
      const open = (extra: Record<string, unknown>) =>
        runner.openSession!({ tenantId: 't1', sessionKey: 'codes', claimEpoch: 1, ...extra });
      const refusedWith = (code: string) => (err: unknown) => codeOf(err) === code;

      await assert.rejects(open({ workspace: 'repo', baseDir }), refusedWith(CODE_SESSION_SOURCE_INVALID));
      await assert.rejects(open({ baseDir: root }), refusedWith(CODE_SESSION_SOURCE_INVALID));
      await assert.rejects(open({ baseDir: join(baseDir, 'missing') }), refusedWith(CODE_SESSION_SOURCE_INVALID));
      await assert.rejects(
        open({ baseDir, mounts: [{ hostPath: baseDir, target: '/etc/evil' }] }),
        refusedWith(CODE_SESSION_SOURCE_INVALID)
      );
      await assert.rejects(open({ workspace: 'nope' }), refusedWith(CODE_UNKNOWN_RUNNER_WORKSPACE));
      await assert.rejects(open({ baseDir, image: 'python:3.12' }), refusedWith(CODE_RUNNER_IMAGE_NOT_ALLOWED));
      await assert.rejects(open({ baseDir, image: '--privileged' }), refusedWith(CODE_RUNNER_IMAGE_NOT_ALLOWED));
      // A socket that is not there yet may appear once the relay starts; a file is a policy refusal.
      await assert.rejects(
        open({ baseDir, relaySocketPath: join(sockDir, 'proxy.sock') }),
        refusedWith(CODE_RELAY_SOCKET_UNAVAILABLE)
      );
      writeFileSync(join(sockDir, 'not-a-socket'), '', 'utf8');
      await assert.rejects(
        open({ baseDir, relaySocketPath: join(sockDir, 'not-a-socket') }),
        refusedWith(CODE_RELAY_SOCKET_NOT_ALLOWED)
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('runner-docker sessions: relay sockets (no Docker needed)', () => {
  it('allocates per-session relay sockets via relaySocketProvider with run metadata, validates allowedRelaySocketDirs, and invokes onSessionClosed', async () => {
    const root = mkdtempSync(join('/tmp', 'neusym-rp-'));
    const sockDir = join(root, 'r');
    const outsideDir = join(root, 'o');
    const baseDir = join(root, 'b');
    const sessionRootDir = join(root, 's');
    mkdirSync(sockDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(baseDir, { recursive: true });
    writeFileSync(join(baseDir, 'hello.txt'), 'hi', 'utf8');

    const servers: ReturnType<typeof createServer>[] = [];
    const makeSocket = async (dir: string, name: string): Promise<string> => {
      const sockPath = join(dir, name);
      const srv = createServer();
      await new Promise<void>((res, rej) => {
        srv.once('error', rej);
        srv.listen(sockPath, () => res());
      });
      servers.push(srv);
      return sockPath;
    };

    try {
      const seenContexts: Array<{
        sessionId: string;
        tenantId: string;
        sessionKey: string;
        claimEpoch: number;
        runId?: string;
        taskId?: string;
        budgetScopeId?: string;
        traceId?: string;
      }> = [];
      const closedSessions: RelaySocketCloseContext[] = [];
      const allocatedByKey = new Map<string, string>();
      const capturedArgs: string[][] = [];
      let nowMs = 1_767_225_600_000;
      const clock = { nowMs: () => nowMs, nowIso: () => new Date(nowMs).toISOString() };

      const runner = createDockerRunnerDriver({
        network: 'none',
        defaultImage: 'node:22-alpine',
        allowedImages: ['node:22-alpine'],
        allowedMountRoots: [root],
        allowedRelaySocketDirs: [sockDir],
        sessionRootDir,
        sessionTtlMs: 60_000,
        clock,
        relaySocketProvider: async (ctx) => {
          seenContexts.push(ctx);
          const p = await makeSocket(sockDir, `${ctx.sessionId}-${ctx.claimEpoch}.sock`);
          allocatedByKey.set(`${ctx.sessionId}:${ctx.claimEpoch}`, p);
          return p;
        },
        onSessionClosed: (info) => {
          closedSessions.push(info);
        },
        execFn: async (dockerArgs) => {
          capturedArgs.push([...dockerArgs]);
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

      const handle = await runner.openSession!({
        tenantId: 't-relay',
        sessionKey: 'run_42',
        claimEpoch: 1,
        baseDir,
        runId: 'run_42',
        taskId: 'task_42',
        budgetScopeId: 'goal_42',
        traceId: 'trace_42',
      });
      assert.equal(seenContexts.length, 1);
      assert.equal(seenContexts[0]!.tenantId, 't-relay');
      assert.equal(seenContexts[0]!.runId, 'run_42');
      assert.equal(seenContexts[0]!.taskId, 'task_42');
      assert.equal(seenContexts[0]!.budgetScopeId, 'goal_42');
      assert.equal(seenContexts[0]!.traceId, 'trace_42');
      const rawSock1 = allocatedByKey.get(`${handle.sessionId}:1`)!;

      // Mutual exclusion: explicit relaySocketPath + relaySocketProvider is refused without invoking provider.
      const beforeContexts = seenContexts.length;
      await assert.rejects(
        () =>
          runner.openSession!({
            tenantId: 't-relay',
            sessionKey: 'run_both',
            claimEpoch: 1,
            baseDir,
            relaySocketPath: rawSock1,
          }),
        (err: unknown) => codeOf(err) === CODE_SESSION_SOURCE_INVALID
      );
      assert.equal(seenContexts.length, beforeContexts, 'provider must not be called when explicit relaySocketPath is refused');

      await runner.execInSession!({
        tenantId: 't-relay',
        sessionId: handle.sessionId,
        claimEpoch: 1,
        command: 'echo',
        args: ['ok'],
      });
      assert.equal(capturedArgs.length, 1);
      const expectedMount = capturedArgs[0]!.find((a) => a.endsWith(`:${RUNNER_RELAY_SOCKET_TARGET}:ro`));
      assert.ok(expectedMount && expectedMount.includes(`${handle.sessionId}-1.sock`), `unexpected relay mount: ${String(expectedMount)}`);

      // Close reports exact raw path returned by provider (even when /tmp resolves to /private/tmp on macOS), epoch, and reason.
      await runner.closeSession!({ tenantId: 't-relay', sessionId: handle.sessionId, claimEpoch: 1 });
      assert.equal(closedSessions.length, 1);
      assert.deepEqual(closedSessions[0], {
        sessionId: handle.sessionId,
        claimEpoch: 1,
        reason: 'closed',
        relaySocketPath: rawSock1,
      });

      // Takeover to epoch 2 invokes onSessionClosed with reason: 'takeover' and old epoch 1 (never epoch 2).
      const h1 = await runner.openSession!({
        tenantId: 't-relay',
        sessionKey: 'run_takeover',
        claimEpoch: 1,
        baseDir,
      });
      const takeoverSock1 = allocatedByKey.get(`${h1.sessionId}:1`)!;
      await runner.openSession!({
        tenantId: 't-relay',
        sessionKey: 'run_takeover',
        claimEpoch: 2,
        baseDir,
      });
      const takeoverSock2 = allocatedByKey.get(`${h1.sessionId}:2`)!;
      const takeoverEvent = closedSessions.find(
        (c) => c.sessionId === h1.sessionId && c.reason === 'takeover'
      );
      assert.deepEqual(takeoverEvent, {
        sessionId: h1.sessionId,
        claimEpoch: 1,
        reason: 'takeover',
        relaySocketPath: takeoverSock1,
      });
      await runner.closeSession!({ tenantId: 't-relay', sessionId: h1.sessionId, claimEpoch: 2 });
      const closeAfterTakeover = closedSessions.find(
        (c) => c.sessionId === h1.sessionId && c.reason === 'closed'
      );
      assert.deepEqual(closeAfterTakeover, {
        sessionId: h1.sessionId,
        claimEpoch: 2,
        reason: 'closed',
        relaySocketPath: takeoverSock2,
      });

      // Adopt takeover when no new socket is allocated keeps the old socket in metadata and does NOT release it.
      const adoptClosed: RelaySocketCloseContext[] = [];
      let adoptEpoch1Sock: string | undefined;
      const adoptRunner = createDockerRunnerDriver({
        network: 'none',
        defaultImage: 'node:22-alpine',
        allowedImages: ['node:22-alpine'],
        allowedMountRoots: [root],
        allowedRelaySocketDirs: [sockDir],
        sessionRootDir,
        clock,
        relaySocketProvider: async (ctx) => {
          if (ctx.claimEpoch === 1) {
            adoptEpoch1Sock = await makeSocket(sockDir, `adopt-${ctx.sessionId}-1.sock`);
            return adoptEpoch1Sock;
          }
          return undefined;
        },
        onSessionClosed: (info) => {
          adoptClosed.push(info);
        },
        execFn: async (dockerArgs) => {
          capturedArgs.push([...dockerArgs]);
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
      const ah1 = await adoptRunner.openSession!({
        tenantId: 't-relay',
        sessionKey: 'run_adopt_keep',
        claimEpoch: 1,
        baseDir,
      });
      await adoptRunner.openSession!({
        tenantId: 't-relay',
        sessionKey: 'run_adopt_keep',
        claimEpoch: 2,
        baseDir,
        onTakeover: 'adopt',
      });
      assert.equal(adoptClosed.length, 0, 'adopt takeover keeping the old socket must not invoke onSessionClosed');
      await adoptRunner.execInSession!({
        tenantId: 't-relay',
        sessionId: ah1.sessionId,
        claimEpoch: 2,
        command: 'echo',
        args: ['still-mounted'],
      });
      const adoptedMount = capturedArgs.at(-1)!.find((a) => a.endsWith(`:${RUNNER_RELAY_SOCKET_TARGET}:ro`));
      assert.ok(adoptedMount && adoptedMount.includes(`adopt-${ah1.sessionId}-1.sock`));
      await adoptRunner.closeSession!({ tenantId: 't-relay', sessionId: ah1.sessionId, claimEpoch: 2 });
      assert.deepEqual(adoptClosed, [
        {
          sessionId: ah1.sessionId,
          claimEpoch: 1,
          reason: 'closed',
          relaySocketPath: adoptEpoch1Sock,
        },
      ]);

      // Reaping an expired session invokes onSessionClosed with reason: 'reaped', raw path, and epoch.
      const hReap = await runner.openSession!({
        tenantId: 't-relay',
        sessionKey: 'run_reap',
        claimEpoch: 1,
        baseDir,
        ttlMs: 1_000,
      });
      const reapSock = allocatedByKey.get(`${hReap.sessionId}:1`)!;
      nowMs += 2_000;
      const reaped = await runner.reapExpiredSessions!();
      assert.equal(reaped.removed, 1);
      assert.deepEqual(
        closedSessions.find((c) => c.sessionId === hReap.sessionId),
        {
          sessionId: hReap.sessionId,
          claimEpoch: 1,
          reason: 'reaped',
          relaySocketPath: reapSock,
        }
      );

      // Failed openSession (expectedBaseDigestSha256 mismatch) invokes onSessionClosed with reason: 'open_failed' and raw path.
      await assert.rejects(
        () =>
          runner.openSession!({
            tenantId: 't-relay',
            sessionKey: 'run_digest_fail',
            claimEpoch: 1,
            baseDir,
            expectedBaseDigestSha256: '0'.repeat(64),
          }),
        (err: unknown) => (err as { code?: unknown }).code === CODE_SESSION_BASE_CHANGED
      );
      const digestFailEvent = closedSessions.find((c) => c.reason === 'open_failed');
      assert.ok(digestFailEvent, 'failed openSession must report reason open_failed');
      assert.equal(digestFailEvent!.claimEpoch, 1);
      assert.equal(digestFailEvent!.relaySocketPath, allocatedByKey.get(`${digestFailEvent!.sessionId}:1`));

      // Provider returning a socket outside allowedRelaySocketDirs is refused fail-closed and triggers open_failed cleanup.
      const badSock = await makeSocket(outsideDir, 'escaped.sock');
      const strictClosed: RelaySocketCloseContext[] = [];
      const strictRunner = createDockerRunnerDriver({
        network: 'none',
        defaultImage: 'node:22-alpine',
        allowedImages: ['node:22-alpine'],
        allowedMountRoots: [root],
        allowedRelaySocketDirs: [sockDir],
        sessionRootDir,
        relaySocketProvider: () => badSock,
        onSessionClosed: (info) => {
          strictClosed.push(info);
        },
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
        () =>
          strictRunner.openSession!({
            tenantId: 't-relay',
            sessionKey: 'run_bad',
            claimEpoch: 1,
            baseDir,
          }),
        (err: unknown) => (err as { code?: unknown }).code === CODE_RELAY_SOCKET_NOT_ALLOWED
      );
      assert.equal(strictClosed.length, 1);
      assert.equal(strictClosed[0]!.claimEpoch, 1);
      assert.equal(strictClosed[0]!.reason, 'open_failed');
      assert.equal(strictClosed[0]!.relaySocketPath, badSock);
    } finally {
      for (const srv of servers) {
        await new Promise<void>((res) => srv.close(() => res()));
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

});

describe(
  '@neusym/driver-runner-docker (persistent sessions on real Docker)',
  { skip: dockerSuite.available ? false : dockerSuite.skipReason },
  () => {
    for (const tc of buildRunnerSessionContractCases(() => {
      const root = mkdtempSync(join(tmpdir(), 'neusym-docker-ses-'));
      const baseDir = join(root, 'base');
      const freshCopyDir = join(root, 'fresh');
      const sessionRootDir = join(root, 'sessions');
      mkdirSync(baseDir, { recursive: true });
      writeFileSync(join(baseDir, 'keep.txt'), 'kept', 'utf8');
      writeFileSync(join(baseDir, 'chmod-me.sh'), '#!/bin/sh\necho hi\n', 'utf8');
      chmodSync(join(baseDir, 'chmod-me.sh'), 0o644);
      writeFileSync(join(baseDir, 'delete-me.txt'), 'bye', 'utf8');
      cpSync(baseDir, freshCopyDir, { recursive: true });

      let nowMs = 1_767_225_600_000;
      const clock = { nowMs: () => nowMs, nowIso: () => new Date(nowMs).toISOString() };
      const maxSessionArchiveBytes = 4096;
      const runner = withLoadTolerantTimeouts(
        createDockerRunnerDriver({
          network: 'none',
          defaultImage: 'node:22-alpine',
          allowedImages: ['node:22-alpine'],
          allowedMountRoots: [root],
          sessionRootDir,
          maxSessionArchiveBytes,
          clock,
        })
      );

      return {
        runner,
        baseDir,
        maxSessionArchiveBytes,
        nodeCommand: 'node',
        image: 'node:22-alpine',
        mutateBase: () => writeFileSync(join(baseDir, 'keep.txt'), 'mutated-on-host', 'utf8'),
        applyArchiveToFreshBase: (archive) => {
          const { resultDigestSha256 } = applySessionArchiveToDir(freshCopyDir, archive);
          return {
            resultDigestSha256,
            binaryHex: readFileSync(join(freshCopyDir, 'bin.dat')).toString('hex'),
            chmodMode: lstatSync(join(freshCopyDir, 'chmod-me.sh')).mode & 0o777,
            symlinkTarget: readlinkSync(join(freshCopyDir, 'rel-link.txt')),
            deletedExists: existsSync(join(freshCopyDir, 'delete-me.txt')),
          };
        },
        advanceClock: (ms) => {
          nowMs += ms;
        },
        cleanup: () => rmSync(root, { recursive: true, force: true }),
      };
    })) {
      it(tc.name, () => tc.run());
    }

    it('persists files across commands, survives process restart, and stops container on AbortSignal', async () => {
      const root = mkdtempSync(join(tmpdir(), 'neusym-docker-ses-persist-'));
      try {
        const baseDir = join(root, 'base');
        const sessionRootDir = join(root, 'sessions');
        mkdirSync(baseDir, { recursive: true });
        writeFileSync(join(baseDir, 'seed.txt'), 'v0', 'utf8');

        const makeRunner = () =>
          withLoadTolerantTimeouts(
            createDockerRunnerDriver({
              network: 'none',
              defaultImage: 'node:22-alpine',
              allowedImages: ['node:22-alpine'],
              allowedMountRoots: [root],
              sessionRootDir,
            })
          );

        const r1 = makeRunner();
        const h1 = await r1.openSession!({
          tenantId: 't1',
          sessionKey: 'persist-run',
          claimEpoch: 1,
          baseDir,
        });
        const first = await r1.execInSession!({
          tenantId: 't1',
          sessionId: h1.sessionId,
          claimEpoch: 1,
          command: 'node',
          args: ['-e', 'require("fs").writeFileSync("step1.txt", "hello-from-step1")'],
        });
        assert.equal(first.exitCode, 0, first.stderr);

        // Simulate a restarted process with a fresh driver instance pointing to the same sessionRootDir
        const r2 = makeRunner();
        const chunks: string[] = [];
        const second = await r2.execInSession!({
          tenantId: 't1',
          sessionId: h1.sessionId,
          claimEpoch: 1,
          command: 'node',
          args: ['-e', 'console.log(require("fs").readFileSync("step1.txt", "utf8"))'],
          onStdout: (c) => chunks.push(c),
        });
        assert.equal(second.exitCode, 0, second.stderr);
        assert.equal(second.stdout.trim(), 'hello-from-step1');
        assert.ok(chunks.join('').includes('hello-from-step1'));

        // AbortSignal cancels the running container cleanly
        const ac = new AbortController();
        const abortTimer = setTimeout(() => ac.abort(), 300);
        const aborted = await r2.execInSession!({
          tenantId: 't1',
          sessionId: h1.sessionId,
          claimEpoch: 1,
          command: 'node',
          args: ['-e', 'setTimeout(() => {}, 30000)'],
          timeoutMs: 20_000,
          signal: ac.signal,
        });
        clearTimeout(abortTimer);
        assert.equal(aborted.timedOut, false);
        assert.equal(aborted.exitCode, null);

        await r2.closeSession!({ tenantId: 't1', sessionId: h1.sessionId, claimEpoch: 1 });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('stops only the session containers of the stopping epoch and older ones', async () => {
      const sessionId = `ses_${randomBytes(16).toString('hex')}`;
      const start = (epoch: number) =>
        spawnSync(
          'docker',
          ['run', '-d', '--rm', '--label', `neusym.session=${sessionId}`, '--label', `neusym.epoch=${epoch}`, 'node:22-alpine', 'sleep', '300'],
          { stdio: 'ignore', timeout: 120_000 }
        ).status;
      const runningAt = (epoch: number) =>
        spawnSync(
          'docker',
          ['ps', '-q', '--filter', `label=neusym.session=${sessionId}`, '--filter', `label=neusym.epoch=${epoch}`],
          { encoding: 'utf8', timeout: 60_000 }
        ).stdout.trim();
      try {
        assert.equal(start(1), 0);
        assert.equal(start(2), 0);
        await stopDockerSessionContainers(sessionId, 1);
        assert.equal(runningAt(1), '', 'the epoch-1 container is still running');
        assert.notEqual(runningAt(2), '', 'stopping epoch 1 removed the epoch-2 container');
        await stopDockerSessionContainers(sessionId, 2);
        assert.equal(runningAt(2), '');
      } finally {
        const left = spawnSync('docker', ['ps', '-aq', '--filter', `label=neusym.session=${sessionId}`], {
          encoding: 'utf8',
        }).stdout.trim();
        if (left) spawnSync('docker', ['rm', '-f', ...left.split(/\s+/)], { stdio: 'ignore' });
      }
    });

    it('enforces relay socket validation, mounts the relay socket read-only, and isolates network', async () => {
      const root = mkdtempSync(join(tmpdir(), 'neusym-docker-relay-'));
      const sockDir = join(root, 'relay');
      const baseDir = join(root, 'base');
      const sessionRootDir = join(root, 'sessions');
      mkdirSync(sockDir, { recursive: true });
      mkdirSync(baseDir, { recursive: true });
      const sockPath = join(sockDir, 'proxy.sock');

      const echoServer = createServer((conn) => {
        conn.on('data', (data) => {
          conn.write(`echo:${data.toString('utf8')}`);
          conn.end();
        });
      });
      await new Promise<void>((res, rej) => {
        echoServer.once('error', rej);
        echoServer.listen(sockPath, () => res());
      });

      try {
        // 1. Relay socket outside allowedRelaySocketDirs is refused with RELAY_SOCKET_NOT_ALLOWED
        const unallowed = createDockerRunnerDriver({
          network: 'none',
          defaultImage: 'node:22-alpine',
          allowedMountRoots: [root],
          sessionRootDir,
          allowedRelaySocketDirs: [],
        });
        await assert.rejects(
          () =>
            unallowed.openSession!({
              tenantId: 't1',
              sessionKey: 'relay-denied',
              claimEpoch: 1,
              baseDir,
              relaySocketPath: sockPath,
            }),
          (err: unknown) => (err as { code?: unknown }).code === CODE_RELAY_SOCKET_NOT_ALLOWED
        );

        // 2. buildDockerRunArgs includes the read-only relay socket bind mount at RUNNER_RELAY_SOCKET_TARGET
        const args = buildDockerRunArgs({
          workDir: baseDir,
          network: 'none',
          image: 'node:22-alpine',
          command: 'node',
          args: ['-e', 'console.log(1)'],
          relaySocketPath: sockPath,
        });
        assert.ok(args.includes(`${sockPath}:${RUNNER_RELAY_SOCKET_TARGET}:ro`));

        // 3. Platform-aware live container proof (never skips, so --fail-on-skip stays green).
        // Platforms covered: the round trip through the socket runs on Linux only (runc). Docker
        // Desktop (macOS, Windows) runs the daemon in a VM and does not carry a host Unix socket
        // through a bind mount the same way, and gVisor (runsc) needs --host-uds; neither is
        // exercised here. See this package's README.
        const runner = withLoadTolerantTimeouts(
          createDockerRunnerDriver({
            network: 'none',
            defaultImage: 'node:22-alpine',
            allowedImages: ['node:22-alpine'],
            allowedMountRoots: [root],
            allowedRelaySocketDirs: [sockDir],
            sessionRootDir,
          })
        );

        if (process.platform === 'linux') {
          const handle = await runner.openSession!({
            tenantId: 't1',
            sessionKey: 'relay-linux',
            claimEpoch: 1,
            baseDir,
            relaySocketPath: sockPath,
          });
          const res = await runner.execInSession!({
            tenantId: 't1',
            sessionId: handle.sessionId,
            claimEpoch: 1,
            command: 'node',
            args: [
              '-e',
              `const net=require('net');` +
                `const c=net.createConnection(${JSON.stringify(RUNNER_RELAY_SOCKET_TARGET)},()=>{c.write('ping');});` +
                `let out='';c.on('data',d=>out+=d.toString());c.on('end',()=>{console.log(out);process.exit(0);});`,
            ],
          });
          assert.equal(res.exitCode, 0, res.stderr);
          assert.equal(res.stdout.trim(), 'echo:ping');
          await runner.closeSession!({ tenantId: 't1', sessionId: handle.sessionId, claimEpoch: 1 });
        }

        // In all platforms, verify a session without relay cannot open outbound TCP
        const netHandle = await runner.openSession!({
          tenantId: 't1',
          sessionKey: 'no-net',
          claimEpoch: 1,
          baseDir,
        });
        const tcpRes = await runner.execInSession!({
          tenantId: 't1',
          sessionId: netHandle.sessionId,
          claimEpoch: 1,
          command: 'node',
          args: [
            '-e',
            `const net=require('net');const s=net.createConnection({host:'1.1.1.1',port:80,timeout:500});` +
              `s.on('error',()=>{console.log('BLOCKED');process.exit(0);});` +
              `s.on('connect',()=>{console.log('CONNECTED');process.exit(1);});`,
          ],
        });
        assert.equal(tcpRes.exitCode, 0, tcpRes.stderr);
        assert.equal(tcpRes.stdout.trim(), 'BLOCKED');
        await runner.closeSession!({ tenantId: 't1', sessionId: netHandle.sessionId, claimEpoch: 1 });
      } finally {
        await new Promise<void>((res) => echoServer.close(() => res()));
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('bind-mounts a relative read-only mount into a session: visible, not writable, and outside the archive and the base digest', async () => {
      const root = mkdtempSync(join(tmpdir(), 'neusym-docker-ses-mount-'));
      try {
        const baseDir = join(root, 'base');
        const depsDir = join(root, 'deps');
        mkdirSync(baseDir, { recursive: true });
        mkdirSync(join(depsDir, 'lib'), { recursive: true });
        writeFileSync(join(baseDir, 'app.txt'), 'v0', 'utf8');
        writeFileSync(join(depsDir, 'lib', 'dep.txt'), 'DEP_MARKER', 'utf8');
        const runner = withLoadTolerantTimeouts(
          createDockerRunnerDriver({
            network: 'none',
            defaultImage: 'node:22-alpine',
            allowedImages: ['node:22-alpine'],
            allowedMountRoots: [root],
            sessionRootDir: join(root, 'sessions'),
          })
        );

        const plain = await runner.openSession!({ tenantId: 't1', sessionKey: 'no-mount', claimEpoch: 1, baseDir });
        const mounted = await runner.openSession!({
          tenantId: 't1',
          sessionKey: 'with-mount',
          claimEpoch: 1,
          baseDir,
          mounts: [{ hostPath: depsDir, target: '.deps', readOnly: true }],
        });
        assert.equal(mounted.baseDigestSha256, plain.baseDigestSha256, 'the mount does not change the base digest');

        const res = await runner.execInSession!({
          tenantId: 't1',
          sessionId: mounted.sessionId,
          claimEpoch: 1,
          command: 'node',
          args: [
            '-e',
            [
              'const fs = require("fs");',
              'const dep = fs.readFileSync(".deps/lib/dep.txt", "utf8");',
              'let writeCode = "written";',
              'try { fs.writeFileSync(".deps/lib/dep.txt", "tampered"); } catch (e) { writeCode = e.code; }',
              'fs.writeFileSync("app.txt", dep);',
              'console.log(JSON.stringify({ dep, writeCode }));',
            ].join(' '),
          ],
        });
        assert.equal(res.exitCode, 0, res.stderr);
        assert.deepEqual(JSON.parse(res.stdout.trim()), { dep: 'DEP_MARKER', writeCode: 'EROFS' });
        assert.equal(readFileSync(join(depsDir, 'lib', 'dep.txt'), 'utf8'), 'DEP_MARKER');

        const archive = await runner.exportSessionArchive!({ tenantId: 't1', sessionId: mounted.sessionId, claimEpoch: 1 });
        assert.deepEqual(archive.entries.map((e) => e.path), ['app.txt']);
        assert.equal(archive.baseDigestSha256, plain.baseDigestSha256);
        await runner.closeSession!({ tenantId: 't1', sessionId: mounted.sessionId, claimEpoch: 1 });
        await runner.closeSession!({ tenantId: 't1', sessionId: plain.sessionId, claimEpoch: 1 });
      } finally {
        // Docker may still be releasing the bind mount for a moment after the container exits.
        for (let attempt = 0; ; attempt++) {
          try {
            rmSync(root, { recursive: true, force: true });
            break;
          } catch (err) {
            if (attempt >= 20) throw err;
            await new Promise((r) => setTimeout(r, 250));
          }
        }
      }
    });
  }
);
