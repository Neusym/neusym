import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { CODE_RUNNER_VCS_UNAVAILABLE, type RunnerExecResult } from '@nsym/contract-runner';
import { createDockerRunnerEngine } from '../src/index.js';
import { createSessionManager, type SessionVcsExecFn } from '../src/sessions.js';

const okResult = (): RunnerExecResult => ({
  exitCode: 0,
  stdout: '',
  stderr: '',
  stdoutTruncated: false,
  stderrTruncated: false,
  timedOut: false,
  durationMs: 0,
});

describe('CoW snapshot pool & optional jj workspace mode (PR 3.1)', () => {
  it('opens 10 parallel sessions with snapshotStrategy auto, produces identical digests, isolates writes, and invalidates on baseDir change', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nsym-snap-pool-'));
    try {
      const baseDir = join(root, 'base');
      const sessionRootDir = join(root, 'sessions');
      const poolDir = join(root, 'pool');
      mkdirSync(join(baseDir, 'src'), { recursive: true });
      writeFileSync(join(baseDir, 'src', 'app.js'), 'export const v = 1;\n', 'utf8');
      writeFileSync(join(baseDir, 'README.md'), 'hello pool\n', 'utf8');

      const runner = createDockerRunnerEngine({
        defaultImage: 'node:22-alpine',
        allowedMountRoots: [root],
        sessionRootDir,
        snapshotStrategy: 'auto',
        snapshotPoolDir: poolDir,
        snapshotPoolMaxEntries: 2,
        execFn: async () => okResult(),
      });

      // Open 10 parallel sessions from the same baseDir
      const handles = await Promise.all(
        Array.from({ length: 10 }, (_, idx) =>
          runner.openSession!({
            tenantId: 't1',
            sessionKey: `parallel-ses-${idx}`,
            claimEpoch: 1,
            baseDir,
          })
        )
      );

      const firstDigest = handles[0]!.baseDigestSha256;
      for (const h of handles) {
        assert.equal(h.baseDigestSha256, firstDigest);
      }

      // Pool should contain exactly 1 cached base entry
      const poolKeysBefore = readdirSync(poolDir).filter((n) => !n.startsWith('.tmp-'));
      assert.equal(poolKeysBefore.length, 1);

      // Mutating a file in session 0 must NOT affect session 1 or the pool entry!
      const ses0File = join(sessionRootDir, handles[0]!.sessionId, 'work', 'src', 'app.js');
      const ses1File = join(sessionRootDir, handles[1]!.sessionId, 'work', 'src', 'app.js');
      const poolFile = join(poolDir, poolKeysBefore[0]!, 'tree', 'src', 'app.js');
      writeFileSync(ses0File, 'export const v = 999;\n', 'utf8');
      assert.equal(readFileSync(ses1File, 'utf8'), 'export const v = 1;\n');
      assert.equal(readFileSync(poolFile, 'utf8'), 'export const v = 1;\n');

      // Mutating baseDir invalidates pool fingerprint immediately
      writeFileSync(join(baseDir, 'src', 'app.js'), 'export const v = 2;\n', 'utf8');
      const nextHandle = await runner.openSession!({
        tenantId: 't1',
        sessionKey: 'after-base-edit',
        claimEpoch: 1,
        baseDir,
      });
      assert.notEqual(nextHandle.baseDigestSha256, firstDigest);
      const nextContent = readFileSync(join(sessionRootDir, nextHandle.sessionId, 'work', 'src', 'app.js'), 'utf8');
      assert.equal(nextContent, 'export const v = 2;\n');

      // LRU cap (maxEntries: 2): creating a 3rd distinct base evicts the oldest pool entry
      writeFileSync(join(baseDir, 'extra.txt'), 'third\n', 'utf8');
      await runner.openSession!({
        tenantId: 't1',
        sessionKey: 'third-base',
        claimEpoch: 1,
        baseDir,
      });
      const poolKeysAfter = readdirSync(poolDir).filter((n) => !n.startsWith('.tmp-'));
      assert.equal(poolKeysAfter.length, 2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('supports vcsMode jj with injected vcsExecFn: initializes colocate repo, excludes .jj from archives, fast-restores on reset, and throws RUNNER_VCS_UNAVAILABLE when missing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nsym-jj-mode-'));
    try {
      const baseDir = join(root, 'base');
      mkdirSync(baseDir, { recursive: true });
      writeFileSync(join(baseDir, 'code.js'), 'export const x = 1;\n', 'utf8');

      // 1. Missing jj binary -> CODE_RUNNER_VCS_UNAVAILABLE
      const missingMgr = createSessionManager(
        {
          sessionRootDir: join(root, 'sessions-missing'),
          sessionTtlMs: 60_000,
          maxSessionArchiveBytes: 1 << 20,
          maxSessionFiles: 1000,
          defaultImage: 'node:22-alpine',
          allowedMountRoots: [root],
          allowWritableMounts: false,
          workspaces: {},
          clock: { nowMs: () => Date.now(), nowIso: () => new Date().toISOString() },
          vcsExecFn: () => ({ status: null, stdout: '', stderr: 'not found', errorCode: 'ENOENT' }),
        },
        {
          stopSession: async () => {},
          execCommand: async () => okResult(),
        }
      );
      await assert.rejects(
        () =>
          missingMgr.openSession({
            tenantId: 't1',
            sessionKey: 'jj-missing',
            claimEpoch: 1,
            baseDir,
            vcsMode: 'jj',
          }),
        (err: unknown) => (err as { code?: unknown }).code === CODE_RUNNER_VCS_UNAVAILABLE
      );

      // 2. Working jj binary (simulated via vcsExecFn)
      const calls: string[] = [];
      const mockJj: SessionVcsExecFn = (cmd, args, cwd) => {
        calls.push(`${cmd} ${args.join(' ')}`);
        if (args[0] === '--version') return { status: 0, stdout: 'jj 0.28.0\n', stderr: '' };
        if (args[0] === 'git' && args[1] === 'init') {
          mkdirSync(join(cwd, '.jj'), { recursive: true });
          writeFileSync(join(cwd, '.jj', 'repo.state'), 'op_initial_123', 'utf8');
          return { status: 0, stdout: 'Initialized repo', stderr: '' };
        }
        if (args[0] === 'op' && args[1] === 'log') {
          return { status: 0, stdout: 'op_initial_123\n', stderr: '' };
        }
        if (args[0] === 'op' && args[1] === 'restore') {
          writeFileSync(join(cwd, 'code.js'), 'export const x = 1;\n', 'utf8');
          return { status: 0, stdout: 'Restored', stderr: '' };
        }
        return { status: 1, stdout: '', stderr: 'unexpected' };
      };

      const sessionRoot = join(root, 'sessions-ok');
      const mgr = createSessionManager(
        {
          sessionRootDir: sessionRoot,
          sessionTtlMs: 60_000,
          maxSessionArchiveBytes: 1 << 20,
          maxSessionFiles: 1000,
          defaultImage: 'node:22-alpine',
          allowedMountRoots: [root],
          allowWritableMounts: false,
          workspaces: {},
          clock: { nowMs: () => Date.now(), nowIso: () => new Date().toISOString() },
          vcsExecFn: mockJj,
        },
        {
          stopSession: async () => {},
          execCommand: async () => okResult(),
        }
      );

      const h1 = await mgr.openSession({
        tenantId: 't1',
        sessionKey: 'jj-ses',
        claimEpoch: 1,
        baseDir,
        vcsMode: 'jj',
      });
      assert.ok(existsSync(join(sessionRoot, h1.sessionId, 'work', '.jj', 'repo.state')));

      // Exported archive must NOT contain .jj/ metadata
      writeFileSync(join(sessionRoot, h1.sessionId, 'work', 'code.js'), 'export const x = 2;\n', 'utf8');
      const archive = await mgr.exportSessionArchive({
        tenantId: 't1',
        sessionId: h1.sessionId,
        claimEpoch: 1,
      });
      assert.equal(archive.entries.some((e) => e.path.startsWith('.jj')), false);
      assert.equal(archive.entries.length, 1);
      assert.equal(archive.entries[0]?.path, 'code.js');

      // Takeover with onTakeover: 'reset' uses fast `jj op restore op_initial_123`!
      const h2 = await mgr.openSession({
        tenantId: 't1',
        sessionKey: 'jj-ses',
        claimEpoch: 2,
        baseDir,
        vcsMode: 'jj',
        onTakeover: 'reset',
      });
      assert.equal(h2.claimEpoch, 2);
      assert.ok(calls.includes('jj op restore op_initial_123'), `expected jj op restore, got ${calls.join(', ')}`);
      assert.equal(readFileSync(join(sessionRoot, h2.sessionId, 'work', 'code.js'), 'utf8'), 'export const x = 1;\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
