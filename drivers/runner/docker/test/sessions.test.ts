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
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, describe, it } from 'node:test';
import {
  applyArchiveToTree,
  buildRunnerSessionContractCases,
  CODE_FENCE_STALE,
  CODE_RELAY_SOCKET_NOT_ALLOWED,
  CODE_RELAY_SOCKET_UNAVAILABLE,
  CODE_RUNNER_IMAGE_NOT_ALLOWED,
  CODE_SESSION_ARCHIVE_CONFLICT,
  CODE_SESSION_BASE_CHANGED,
  CODE_SESSION_SOURCE_INVALID,
  CODE_SESSION_UNSAFE_SYMLINK,
  CODE_UNKNOWN_RUNNER_WORKSPACE,
  computeTreeDigest,
  RUNNER_RELAY_SOCKET_TARGET,
  RUNNER_SESSION_ARCHIVE_FORMAT,
  validateSessionArchive,
  type RunnerExecResult,
  type RunnerSessionArchive,
  type RunnerTreeEntry,
} from '@neusym/contract-runner';
import { mergeText3Way } from '@neusym/lib-workspace-merge';
import { sha256Hex } from '@neusym/sdk';
import {
  applySessionArchivesToDir,
  applySessionArchiveToDir,
  diffTrees,
  isRelativeSymlinkWithinTree,
  readSessionFileNoFollow,
  scanTree,
  snapshotTree,
} from '../src/session-tree.js';
import { createSessionManager } from '../src/sessions.js';
import {
  buildDockerRunArgs,
  createDockerRunnerDriver,
  selectSessionContainersUpToEpoch,
  stopDockerSessionContainers,
  type RelaySocketCloseContext,
} from '../src/index.js';
import { DOCKER_PROBE_TIMEOUT_MS, withLoadTolerantTimeouts } from './load-tolerant.js';

const codeOf = (err: unknown): unknown => (err as { code?: unknown } | null)?.code;

/** The archive a session export would produce for `baseDir` changed into `workDir`. */
function archiveBetween(baseDir: string, workDir: string): { archive: RunnerSessionArchive; base: readonly RunnerTreeEntry[] } {
  const base = scanTree(baseDir);
  const current = scanTree(workDir);
  const entries = diffTrees(base, current, (rel, max) => readSessionFileNoFollow(join(workDir, rel), max), 1 << 20);
  return {
    base,
    archive: {
      format: RUNNER_SESSION_ARCHIVE_FORMAT,
      sessionId: 'ses_' + 'd'.repeat(32),
      claimEpoch: 1,
      baseDigestSha256: computeTreeDigest(base),
      resultDigestSha256: computeTreeDigest(current),
      entries,
    },
  };
}

function symlinkArchive(links: Readonly<Record<string, string>>): RunnerSessionArchive {
  const tree: RunnerTreeEntry[] = Object.entries(links).map(([path, target]) => ({
    path,
    kind: 'symlink',
    sha256: sha256Hex(target),
    symlinkTarget: target,
  }));
  return {
    format: RUNNER_SESSION_ARCHIVE_FORMAT,
    sessionId: 'ses_' + 'e'.repeat(32),
    claimEpoch: 1,
    baseDigestSha256: computeTreeDigest([]),
    resultDigestSha256: computeTreeDigest(tree),
    entries: tree.map((e) => ({ path: e.path, kind: 'symlink', sha256: e.sha256, symlinkTarget: e.symlinkTarget! })),
  };
}

const dockerAvailable = spawnSync('docker', ['info'], { stdio: 'ignore', timeout: DOCKER_PROBE_TIMEOUT_MS }).status === 0;
if (!dockerAvailable && (process.env.NEUSYM_REQUIRE_DOCKER === '1' || process.env.NEUSYM_FAIL_ON_SKIP === '1')) {
  throw new Error(
    'Docker runner@1 session suite is required (NEUSYM_REQUIRE_DOCKER / NEUSYM_FAIL_ON_SKIP), but no Docker daemon is reachable.'
  );
}

describe('runner@1 pure tree-digest and archive helpers', () => {
  it('computes deterministic tree digests, applies archives purely, and rejects traversal paths', () => {
    const base: RunnerTreeEntry[] = [
      { path: 'a.txt', kind: 'file', mode: 0o644, sha256: sha256Hex('hello') },
      { path: 'b.sh', kind: 'file', mode: 0o644, sha256: sha256Hex('echo 1') },
    ];
    const baseDigest = computeTreeDigest(base);
    // Order-independent
    assert.equal(computeTreeDigest([base[1]!, base[0]!]), baseDigest);

    const newFileHash = sha256Hex('world');
    const linkTarget = 'a.txt';
    const nextTree: RunnerTreeEntry[] = [
      { path: 'a.txt', kind: 'file', mode: 0o644, sha256: sha256Hex('hello') },
      { path: 'b.sh', kind: 'file', mode: 0o755, sha256: sha256Hex('echo 1') },
      { path: 'c.txt', kind: 'file', mode: 0o600, sha256: newFileHash },
      { path: 'link', kind: 'symlink', sha256: sha256Hex(linkTarget), symlinkTarget: linkTarget },
    ];
    const archive: RunnerSessionArchive = {
      format: RUNNER_SESSION_ARCHIVE_FORMAT,
      sessionId: 'ses_' + 'a'.repeat(32),
      claimEpoch: 1,
      baseDigestSha256: baseDigest,
      resultDigestSha256: computeTreeDigest(nextTree),
      entries: [
        { path: 'b.sh', kind: 'file', mode: 0o755, sha256: sha256Hex('echo 1') },
        {
          path: 'c.txt',
          kind: 'file',
          mode: 0o600,
          sha256: newFileHash,
          contentBase64: Buffer.from('world', 'utf8').toString('base64'),
        },
        { path: 'link', kind: 'symlink', sha256: sha256Hex(linkTarget), symlinkTarget: linkTarget },
      ],
    };

    const applied = applyArchiveToTree(base, archive);
    assert.deepEqual(applied, nextTree);

    // Reject traversal path
    assert.throws(
      () =>
        validateSessionArchive({
          ...archive,
          entries: [{ path: '../escape.txt', kind: 'deleted' }],
        }),
      /unsafe/i
    );
  });

  it('session-tree applySessionArchiveToDir rejects escaping symlinks and writes through symlink parents', () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-tree-apply-'));
    try {
      const baseDigest = computeTreeDigest([]);
      const badTarget = '../../etc/passwd';
      const badLinkEntry: RunnerTreeEntry = {
        path: 'sub/bad-link',
        kind: 'symlink',
        sha256: sha256Hex(badTarget),
        symlinkTarget: badTarget,
      };
      const escapingArchive: RunnerSessionArchive = {
        format: RUNNER_SESSION_ARCHIVE_FORMAT,
        sessionId: 'ses_' + 'b'.repeat(32),
        claimEpoch: 1,
        baseDigestSha256: baseDigest,
        resultDigestSha256: computeTreeDigest([badLinkEntry]),
        entries: [
          {
            path: 'sub/bad-link',
            kind: 'symlink',
            sha256: badLinkEntry.sha256,
            symlinkTarget: badTarget,
          },
        ],
      };
      assert.throws(
        () => applySessionArchiveToDir(dir, escapingArchive),
        (err: unknown) => (err as { code?: unknown }).code === CODE_SESSION_UNSAFE_SYMLINK
      );

      // Symlinked parent directory on disk must refuse writes
      const outside = mkdtempSync(join(tmpdir(), 'neusym-tree-outside-'));
      try {
        symlinkSync(outside, join(dir, 'linked-dir'));
        const content = Buffer.from('owned', 'utf8');
        const fileHash = sha256Hex('owned');
        const parentEscapeArchive: RunnerSessionArchive = {
          format: RUNNER_SESSION_ARCHIVE_FORMAT,
          sessionId: 'ses_' + 'c'.repeat(32),
          claimEpoch: 1,
          baseDigestSha256: baseDigest,
          resultDigestSha256: computeTreeDigest([
            { path: 'linked-dir/pwn.txt', kind: 'file', mode: 0o644, sha256: fileHash },
          ]),
          entries: [
            {
              path: 'linked-dir/pwn.txt',
              kind: 'file',
              mode: 0o644,
              sha256: fileHash,
              contentBase64: content.toString('base64'),
            },
          ],
        };
        assert.throws(
          () => applySessionArchiveToDir(dir, parentEscapeArchive),
          (err: unknown) => (err as { code?: unknown }).code === CODE_SESSION_UNSAFE_SYMLINK
        );
        assert.equal(existsSync(join(outside, 'pwn.txt')), false);
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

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

  it('a stale close neither stops the new holder\'s command nor deletes its folder', async () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-ses-fence-'));
    try {
      const baseDir = join(root, 'base');
      mkdirSync(baseDir);
      writeFileSync(join(baseDir, 'a.txt'), 'a', 'utf8');
      // Stand-in containers: one per epoch, stopped by epoch like the docker labels.
      const running = new Set<number>();
      const stopCalls: number[] = [];
      let releaseStaleStop!: () => void;
      const staleStopGate = new Promise<void>((resolve) => {
        releaseStaleStop = resolve;
      });
      let finishCommand!: () => void;
      const manager = createSessionManager(
        {
          sessionRootDir: join(root, 'sessions'),
          sessionTtlMs: 3_600_000,
          maxSessionArchiveBytes: 1 << 20,
          maxSessionFiles: 1000,
          defaultImage: 'node:22-alpine',
          allowedMountRoots: [root],
          allowWritableMounts: false,
          workspaces: {},
          clock: { nowMs: () => Date.now(), nowIso: () => new Date().toISOString() },
        },
        {
          stopSession: async (_sessionId, maxEpoch) => {
            stopCalls.push(maxEpoch);
            // The stale holder's stop is slow; the takeover happens while it waits.
            if (stopCalls.length === 1) await staleStopGate;
            for (const epoch of [...running]) if (epoch <= maxEpoch) running.delete(epoch);
          },
          execCommand: async (meta, _workDir, _request, assertStillHeld) => {
            assertStillHeld();
            running.add(meta.claimEpoch);
            await new Promise<void>((resolve) => {
              finishCommand = resolve;
            });
            const survived = running.delete(meta.claimEpoch);
            return okResult(survived ? 0 : null);
          },
        }
      );

      const h1 = await manager.openSession({ tenantId: 't1', sessionKey: 'k', claimEpoch: 1, baseDir });
      const staleClose = manager.closeSession({ tenantId: 't1', sessionId: h1.sessionId, claimEpoch: 1 });
      const h2 = await manager.openSession({
        tenantId: 't1',
        sessionKey: 'k',
        claimEpoch: 2,
        baseDir,
        onTakeover: 'adopt',
      });
      assert.equal(h2.claimEpoch, 2);
      const command = manager.execInSession({
        tenantId: 't1',
        sessionId: h2.sessionId,
        claimEpoch: 2,
        command: 'run',
      });
      assert.ok(running.has(2));

      releaseStaleStop();
      await assert.rejects(staleClose, (err: unknown) => codeOf(err) === CODE_FENCE_STALE);
      assert.deepEqual(stopCalls, [1, 1], 'the close and the takeover stop epoch 1 and older only');
      assert.ok(running.has(2), "the stale close stopped the new holder's command");
      const sessionDir = join(root, 'sessions', h2.sessionId);
      assert.equal(JSON.parse(readFileSync(join(sessionDir, 'meta.json'), 'utf8')).claimEpoch, 2);
      assert.equal(readFileSync(join(sessionDir, 'work', 'a.txt'), 'utf8'), 'a');

      finishCommand();
      assert.equal((await command).exitCode, 0);
      await manager.closeSession({ tenantId: 't1', sessionId: h2.sessionId, claimEpoch: 2 });
      assert.equal(existsSync(sessionDir), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('picks only the containers of the stopping epoch and older ones', () => {
    const ps = ['aaa 1', 'bbb 2', 'ccc 3', 'ddd', 'eee junk', ''].join('\n');
    assert.deepEqual(selectSessionContainersUpToEpoch(ps, 2), ['aaa', 'bbb', 'ddd', 'eee']);
    assert.deepEqual(selectSessionContainersUpToEpoch(ps, 0), ['ddd', 'eee']);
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

describe('runner session trees: symlinks that only resolve outside, and file/folder changes', () => {
  it('refuses `..` after a name, which can climb through another link', () => {
    assert.equal(isRelativeSymlinkWithinTree('a/b', '..'), true);
    assert.equal(isRelativeSymlinkWithinTree('x/y/l', '../../z/w'), true);
    assert.equal(isRelativeSymlinkWithinTree('x/l', './../z'), true);
    assert.equal(isRelativeSymlinkWithinTree('c', 'a/b/..'), false);
    assert.equal(isRelativeSymlinkWithinTree('c', 'a/../b'), false);
    assert.equal(isRelativeSymlinkWithinTree('x/l', '../../z'), false);
    assert.equal(isRelativeSymlinkWithinTree('l', '/etc/passwd'), false);
  });

  it('snapshotTree does not copy a link that leaves the tree through another link', () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-snap-chain-'));
    try {
      const src = join(root, 'src');
      const dest = join(root, 'dest');
      mkdirSync(join(src, 'a'), { recursive: true });
      mkdirSync(dest);
      symlinkSync('..', join(src, 'a', 'b'));
      symlinkSync('a/b/..', join(src, 'c'));
      // The text of c normalizes to "a", but the kernel lands in the folder above src. (Node's
      // JavaScript realpathSync normalizes link text the same wrong way; the native one asks the kernel.)
      assert.equal(realpathSync.native(join(src, 'c')), realpathSync.native(root));
      const entries = snapshotTree(src, dest, { excludeDirs: new Set(), excludePatterns: [] });
      assert.deepEqual(
        entries.map((e) => e.path),
        ['a/b']
      );
      assert.equal(existsSync(join(dest, 'c')), false);
      assert.equal(lstatSync(join(dest, 'a', 'b')).isSymbolicLink(), true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('applySessionArchiveToDir refuses links that resolve outside, however they get there', () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-apply-chain-'));
    try {
      const dir = join(root, 'dir');
      const outside = join(root, 'outside');
      mkdirSync(dir);
      mkdirSync(outside);
      const unsafe = (err: unknown) => codeOf(err) === CODE_SESSION_UNSAFE_SYMLINK;

      // Two links that are each "inside" by their text: c -> a/b/.. climbs above dir through a/b -> ..
      assert.throws(() => applySessionArchiveToDir(dir, symlinkArchive({ 'a/b': '..', c: 'a/b/..' })), unsafe);
      assert.equal(existsSync(join(dir, 'a')), false, 'nothing is written before the archive is refused');

      // A link already in dir that leads outside (as a snapshot would have skipped) is not a way out either.
      symlinkSync(outside, join(dir, 'lib'));
      assert.throws(() => applySessionArchiveToDir(dir, symlinkArchive({ x: 'lib/secret' })), unsafe);
      assert.equal(existsSync(join(dir, 'x')), false);
      rmSync(join(dir, 'lib'));

      // An archive must not send a link already in dir outside by turning a folder it passes into a link.
      mkdirSync(join(dir, 'p', 'q'), { recursive: true });
      writeFileSync(join(dir, 'p', 'q', 'f.txt'), 'f', 'utf8');
      symlinkSync('p/q/../..', join(dir, 'old'));
      const baseTree: RunnerTreeEntry[] = [
        { path: 'old', kind: 'symlink', sha256: sha256Hex('p/q/../..'), symlinkTarget: 'p/q/../..' },
        { path: 'p/q/f.txt', kind: 'file', mode: lstatSync(join(dir, 'p', 'q', 'f.txt')).mode & 0o777, sha256: sha256Hex('f') },
      ];
      const redirected: RunnerTreeEntry[] = [
        baseTree[0]!,
        { path: 'p/q', kind: 'symlink', sha256: sha256Hex('..'), symlinkTarget: '..' },
      ];
      assert.throws(
        () =>
          applySessionArchiveToDir(dir, {
            format: RUNNER_SESSION_ARCHIVE_FORMAT,
            sessionId: 'ses_' + 'f'.repeat(32),
            claimEpoch: 1,
            baseDigestSha256: computeTreeDigest(baseTree),
            resultDigestSha256: computeTreeDigest(redirected),
            entries: [
              { path: 'p/q', kind: 'symlink', sha256: sha256Hex('..'), symlinkTarget: '..' },
              { path: 'p/q/f.txt', kind: 'deleted' },
            ],
          }),
        unsafe
      );
      assert.equal(readFileSync(join(dir, 'p', 'q', 'f.txt'), 'utf8'), 'f');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('applies a path that changes between file, folder and link, like applyArchiveToTree', () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-apply-kinds-'));
    try {
      const build = (dir: string): void => {
        mkdirSync(join(dir, 'folder-to-file', 'sub'), { recursive: true });
        mkdirSync(join(dir, 'folder-to-link'), { recursive: true });
        writeFileSync(join(dir, 'keep.txt'), 'keep', 'utf8');
        writeFileSync(join(dir, 'file-to-folder'), 'was a file', 'utf8');
        writeFileSync(join(dir, 'folder-to-file', 'x.txt'), 'x', 'utf8');
        writeFileSync(join(dir, 'folder-to-file', 'sub', 'y.txt'), 'y', 'utf8');
        writeFileSync(join(dir, 'folder-to-link', 'q.txt'), 'q', 'utf8');
        symlinkSync('keep.txt', join(dir, 'link-to-folder'));
      };
      const baseDir = join(root, 'base');
      const workDir = join(root, 'work');
      const targetDir = join(root, 'target');
      for (const d of [baseDir, workDir, targetDir]) build(d);

      // What the session did:
      rmSync(join(workDir, 'file-to-folder'));
      mkdirSync(join(workDir, 'file-to-folder'));
      writeFileSync(join(workDir, 'file-to-folder', 'inner.txt'), 'now a folder', 'utf8');
      rmSync(join(workDir, 'folder-to-file'), { recursive: true });
      writeFileSync(join(workDir, 'folder-to-file'), 'now a file', 'utf8');
      rmSync(join(workDir, 'folder-to-link'), { recursive: true });
      symlinkSync('keep.txt', join(workDir, 'folder-to-link'));
      rmSync(join(workDir, 'link-to-folder'));
      mkdirSync(join(workDir, 'link-to-folder'));
      writeFileSync(join(workDir, 'link-to-folder', 'z.txt'), 'z', 'utf8');

      const { archive, base } = archiveBetween(baseDir, workDir);
      const pure = applyArchiveToTree(base, archive);
      const applied = applySessionArchiveToDir(targetDir, archive);
      assert.equal(applied.resultDigestSha256, archive.resultDigestSha256);
      assert.equal(computeTreeDigest(pure), applied.resultDigestSha256);
      assert.equal(readFileSync(join(targetDir, 'file-to-folder', 'inner.txt'), 'utf8'), 'now a folder');
      assert.equal(readFileSync(join(targetDir, 'folder-to-file'), 'utf8'), 'now a file');
      assert.equal(readlinkSync(join(targetDir, 'folder-to-link')), 'keep.txt');
      assert.equal(lstatSync(join(targetDir, 'link-to-folder')).isDirectory(), true);

      // A folder that still holds something the archive does not describe (an ignored folder) is
      // never removed, and nothing else in the archive is applied either.
      const guarded = join(root, 'guarded');
      build(guarded);
      mkdirSync(join(guarded, 'folder-to-file', 'node_modules'));
      writeFileSync(join(guarded, 'folder-to-file', 'node_modules', 'dep.js'), 'dep', 'utf8');
      assert.throws(() => applySessionArchiveToDir(guarded, archive), /node_modules\/dep\.js/);
      assert.equal(readFileSync(join(guarded, 'folder-to-file', 'node_modules', 'dep.js'), 'utf8'), 'dep');
      assert.equal(readFileSync(join(guarded, 'file-to-folder'), 'utf8'), 'was a file');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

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

  it('supports domain-agnostic 3-way text merge on parallel archives while failing closed on real conflicts, binary files, and deletions', () => {
    // 1. Direct unit checks on mergeText3Way
    const baseDoc = ['Section 1', 'line a', 'line b', 'Section 2', 'line c', 'line d', 'Section 3', 'line e', ''].join('\n');
    const oursDoc = ['Section 1', 'line a (edited)', 'line b', 'Section 2', 'line c', 'line d', 'Section 3', 'line e', ''].join('\n');
    const theirsDoc = ['Section 1', 'line a', 'line b', 'Section 2', 'line c', 'line d', 'Section 3', 'line e (edited)', ''].join('\n');
    const clean = mergeText3Way(baseDoc, oursDoc, theirsDoc);
    assert.equal(clean.ok, true);
    if (clean.ok) {
      assert.equal(
        clean.merged,
        ['Section 1', 'line a (edited)', 'line b', 'Section 2', 'line c', 'line d', 'Section 3', 'line e (edited)', ''].join('\n')
      );
    }
    // Identical edits converge cleanly
    assert.deepEqual(mergeText3Way(baseDoc, oursDoc, oursDoc), { ok: true, merged: oursDoc });
    // Adjacent or overlapping edits fail closed
    const adjOurs = ['Section 1', 'line a (v1)', 'line b', 'Section 2', 'line c', 'line d', 'Section 3', 'line e', ''].join('\n');
    const adjTheirs = ['Section 1', 'line a', 'line b (v2)', 'Section 2', 'line c', 'line d', 'Section 3', 'line e', ''].join('\n');
    const adjRes = mergeText3Way(baseDoc, adjOurs, adjTheirs);
    assert.equal(adjRes.ok, false);
    if (!adjRes.ok) {
      assert.ok(adjRes.conflicts.length >= 1);
    }

    // 2. Disk-level applySessionArchivesToDir tests
    const root = mkdtempSync(join(tmpdir(), 'neusym-3way-merge-'));
    try {
      const baseDir = join(root, 'base');
      mkdirSync(baseDir, { recursive: true });
      writeFileSync(join(baseDir, 'document.md'), baseDoc, 'utf8');
      writeFileSync(join(baseDir, 'other.txt'), 'untouched\n', 'utf8');
      writeFileSync(join(baseDir, 'blob.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03]));
      const baseEntries = scanTree(baseDir);

      const makeArchive = (name: string, mutate: (d: string) => void): RunnerSessionArchive => {
        const work = join(root, name);
        cpSync(baseDir, work, { recursive: true });
        mutate(work);
        return archiveBetween(baseDir, work).archive;
      };

      const archTop = makeArchive('w-top', (d) => {
        writeFileSync(join(d, 'document.md'), oursDoc, 'utf8');
        writeFileSync(join(d, 'from-top.txt'), 'top\n', 'utf8');
      });
      const archBottom = makeArchive('w-bottom', (d) => {
        writeFileSync(join(d, 'document.md'), theirsDoc, 'utf8');
        writeFileSync(join(d, 'from-bottom.txt'), 'bottom\n', 'utf8');
      });

      // Default strategy ('fail') rejects overlapping paths unchanged
      const targetFail = join(root, 'target-fail');
      cpSync(baseDir, targetFail, { recursive: true });
      assert.throws(
        () => applySessionArchivesToDir(targetFail, baseEntries, [archTop, archBottom]),
        (err: unknown) => codeOf(err) === CODE_SESSION_ARCHIVE_CONFLICT
      );
      assert.equal(readFileSync(join(targetFail, 'document.md'), 'utf8'), baseDoc);
      assert.equal(existsSync(join(targetFail, 'from-top.txt')), false);

      // 'text-merge-3way' merges non-overlapping top + bottom edits cleanly and verifies tree digest
      const targetOk = join(root, 'target-ok');
      cpSync(baseDir, targetOk, { recursive: true });
      const applied = applySessionArchivesToDir(targetOk, baseEntries, [archTop, archBottom], {
        conflictStrategy: 'text-merge-3way',
      });
      assert.equal(
        readFileSync(join(targetOk, 'document.md'), 'utf8'),
        ['Section 1', 'line a (edited)', 'line b', 'Section 2', 'line c', 'line d', 'Section 3', 'line e (edited)', ''].join('\n')
      );
      assert.equal(readFileSync(join(targetOk, 'from-top.txt'), 'utf8'), 'top\n');
      assert.equal(readFileSync(join(targetOk, 'from-bottom.txt'), 'utf8'), 'bottom\n');
      assert.equal(applied.resultDigestSha256, computeTreeDigest(scanTree(targetOk)));

      // Same-line conflict -> fail-closed with zero disk mutations
      const archSameLine = makeArchive('w-same-line', (d) => {
        writeFileSync(
          join(d, 'document.md'),
          ['Section 1', 'line a (different)', 'line b', 'Section 2', 'line c', 'line d', 'Section 3', 'line e', ''].join('\n'),
          'utf8'
        );
      });
      const targetConflict = join(root, 'target-conflict');
      cpSync(baseDir, targetConflict, { recursive: true });
      assert.throws(
        () =>
          applySessionArchivesToDir(targetConflict, baseEntries, [archTop, archSameLine], {
            conflictStrategy: 'text-merge-3way',
          }),
        (err: unknown) => codeOf(err) === CODE_SESSION_ARCHIVE_CONFLICT
      );
      assert.equal(readFileSync(join(targetConflict, 'document.md'), 'utf8'), baseDoc);
      assert.equal(existsSync(join(targetConflict, 'from-top.txt')), false);

      // Binary (NUL-byte) conflict -> fail-closed
      const archBinA = makeArchive('w-bin-a', (d) => writeFileSync(join(d, 'blob.bin'), Buffer.from([0x00, 0x09, 0x02, 0x03])));
      const archBinB = makeArchive('w-bin-b', (d) => writeFileSync(join(d, 'blob.bin'), Buffer.from([0x00, 0x01, 0x02, 0x08])));
      const targetBin = join(root, 'target-bin');
      cpSync(baseDir, targetBin, { recursive: true });
      assert.throws(
        () =>
          applySessionArchivesToDir(targetBin, baseEntries, [archBinA, archBinB], {
            conflictStrategy: 'text-merge-3way',
          }),
        (err: unknown) => codeOf(err) === CODE_SESSION_ARCHIVE_CONFLICT
      );
      assert.deepEqual(readFileSync(join(targetBin, 'blob.bin')), Buffer.from([0x00, 0x01, 0x02, 0x03]));

      // Delete vs edit conflict -> fail-closed
      const archDel = makeArchive('w-del', (d) => rmSync(join(d, 'document.md')));
      const targetDel = join(root, 'target-del');
      cpSync(baseDir, targetDel, { recursive: true });
      assert.throws(
        () =>
          applySessionArchivesToDir(targetDel, baseEntries, [archTop, archDel], {
            conflictStrategy: 'text-merge-3way',
          }),
        (err: unknown) => codeOf(err) === CODE_SESSION_ARCHIVE_CONFLICT
      );
      assert.equal(readFileSync(join(targetDel, 'document.md'), 'utf8'), baseDoc);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('applySessionArchivesToDir supports ast-merge-3way and optional externalMerger hook', () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-ast-merge-'));
    try {
      const baseDir = join(root, 'base');
      mkdirSync(baseDir, { recursive: true });
      const baseJs = 'export function main() {\n  return 1;\n}\n';
      const baseJson = JSON.stringify({ currencies: ['USD'], rates: { US: 0.08 } }, null, 2) + '\n';
      writeFileSync(join(baseDir, 'service.js'), baseJs, 'utf8');
      writeFileSync(join(baseDir, 'billing.json'), baseJson, 'utf8');
      const baseEntries = scanTree(baseDir);

      const makeArchive = (name: string, mutate: (dir: string) => void): RunnerSessionArchive => {
        const work = join(root, name);
        cpSync(baseDir, work, { recursive: true });
        mutate(work);
        return archiveBetween(baseDir, work).archive;
      };

      const archA = makeArchive('w-a', (d) => {
        writeFileSync(join(d, 'service.js'), baseJs + '\nexport function alpha() {\n  return "a";\n}\n', 'utf8');
        writeFileSync(
          join(d, 'billing.json'),
          JSON.stringify({ currencies: ['USD', 'CAD'], rates: { US: 0.08, CA: 0.13 } }, null, 2) + '\n',
          'utf8'
        );
      });
      const archB = makeArchive('w-b', (d) => {
        writeFileSync(join(d, 'service.js'), baseJs + '\nexport function beta() {\n  return "b";\n}\n', 'utf8');
        writeFileSync(
          join(d, 'billing.json'),
          JSON.stringify({ currencies: ['USD', 'AUD'], rates: { US: 0.08, AU: 0.1 } }, null, 2) + '\n',
          'utf8'
        );
      });

      // text-merge-3way fails due to EOF / JSON adjacency conflict
      const targetText = join(root, 'target-text');
      cpSync(baseDir, targetText, { recursive: true });
      assert.throws(
        () => applySessionArchivesToDir(targetText, baseEntries, [archA, archB], { conflictStrategy: 'text-merge-3way' }),
        (err: unknown) => codeOf(err) === CODE_SESSION_ARCHIVE_CONFLICT
      );

      // ast-merge-3way merges both cleanly
      const targetAst = join(root, 'target-ast');
      cpSync(baseDir, targetAst, { recursive: true });
      const applied = applySessionArchivesToDir(targetAst, baseEntries, [archA, archB], {
        conflictStrategy: 'ast-merge-3way',
      });
      const mergedJs = readFileSync(join(targetAst, 'service.js'), 'utf8');
      assert.ok(mergedJs.includes('export function alpha()'));
      assert.ok(mergedJs.includes('export function beta()'));
      const mergedJson = JSON.parse(readFileSync(join(targetAst, 'billing.json'), 'utf8')) as {
        currencies: string[];
        rates: Record<string, number>;
      };
      assert.deepEqual(mergedJson.currencies, ['USD', 'CAD', 'AUD']);
      assert.deepEqual(mergedJson.rates, { US: 0.08, CA: 0.13, AU: 0.1 });
      assert.equal(applied.resultDigestSha256, computeTreeDigest(scanTree(targetAst)));

      // externalMerger hook overrides built-in merger when returning a result
      const targetExt = join(root, 'target-ext');
      cpSync(baseDir, targetExt, { recursive: true });
      const seenPaths: string[] = [];
      applySessionArchivesToDir(targetExt, baseEntries, [archA, archB], {
        conflictStrategy: 'ast-merge-3way',
        externalMerger: (input) => {
          seenPaths.push(input.path);
          if (input.path === 'service.js') {
            return { ok: true, merged: '// custom-external\n' + baseJs, strategyUsed: 'ecmascript-entity-3way' };
          }
          return undefined;
        },
      });
      assert.ok(seenPaths.includes('service.js'));
      assert.ok(seenPaths.includes('billing.json'));
      assert.ok(readFileSync(join(targetExt, 'service.js'), 'utf8').startsWith('// custom-external\n'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe(
  '@neusym/driver-runner-docker (persistent sessions on real Docker)',
  { skip: dockerAvailable ? false : 'no Docker daemon' },
  () => {
    before(
      () => {
        if (spawnSync('docker', ['image', 'inspect', 'node:22-alpine'], { stdio: 'ignore' }).status === 0) return;
        const pulled = spawnSync('docker', ['pull', 'node:22-alpine'], { stdio: 'ignore', timeout: 300_000 });
        assert.equal(pulled.status, 0, 'docker pull node:22-alpine failed');
      },
      { timeout: 310_000 }
    );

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
  }
);
