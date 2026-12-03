import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CODE_RUNNER_VCS_UNAVAILABLE, computeTreeDigest, type RunnerExecResult } from '@neusym/contract-runner';
import { createDockerRunnerDriver } from '../src/index.js';
import { scanTree } from '../src/session-tree.js';
import { materializeFromSnapshotPool } from '../src/snapshot-pool.js';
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
    const root = mkdtempSync(join(tmpdir(), 'neusym-snap-pool-'));
    try {
      const baseDir = join(root, 'base');
      const sessionRootDir = join(root, 'sessions');
      const poolDir = join(root, 'pool');
      mkdirSync(join(baseDir, 'src'), { recursive: true });
      writeFileSync(join(baseDir, 'src', 'app.js'), 'export const v = 1;\n', 'utf8');
      writeFileSync(join(baseDir, 'README.md'), 'hello pool\n', 'utf8');

      const runner = createDockerRunnerDriver({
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
    const root = mkdtempSync(join(tmpdir(), 'neusym-jj-mode-'));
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
          allowWritableMounts: false,
          allowedMountRoots: [root],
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
          allowWritableMounts: false,
          allowedMountRoots: [root],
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

  it('forwards externalMerger through createSessionManager so custom language mergers work under ast-merge-3way', async () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-ext-merger-'));
    try {
      const baseDir = join(root, 'base');
      const sessionRoot = join(root, 'sessions');
      mkdirSync(baseDir, { recursive: true });
      writeFileSync(join(baseDir, 'calc.py'), 'def base_fn():\n    return 1\n', 'utf8');

      let mergerCalled = 0;
      const mgr = createSessionManager(
        {
          sessionRootDir: sessionRoot,
          sessionTtlMs: 60_000,
          maxSessionArchiveBytes: 1024 * 1024,
          maxSessionFiles: 1000,
          defaultImage: 'node:22-alpine',
          allowWritableMounts: false,
          allowedMountRoots: [root],
          snapshotStrategy: 'auto',
          externalMerger: ({ path, base, ours, theirs }) => {
            if (!path.endsWith('.py')) return undefined;
            mergerCalled++;
            const oursAdded = ours.replace(base, '');
            const theirsAdded = theirs.replace(base, '');
            return { ok: true, merged: `${base}${oursAdded}${theirsAdded}`, strategyUsed: 'ecmascript-entity-3way' };
          },
          workspaces: {},
          clock: { nowMs: () => 1_767_225_600_000, nowIso: () => '2026-01-01T00:00:00.000Z' },
        },
        {
          stopSession: async () => {},
          execCommand: async () => okResult(),
        }
      );

      const s1 = await mgr.openSession({ tenantId: 't1', sessionKey: 'py-a', claimEpoch: 1, baseDir });
      writeFileSync(join(sessionRoot, s1.sessionId, 'work', 'calc.py'), 'def base_fn():\n    return 1\n\ndef fn_a():\n    return 2\n', 'utf8');
      const archA = await mgr.exportSessionArchive({ tenantId: 't1', sessionId: s1.sessionId, claimEpoch: 1 });

      const s2 = await mgr.openSession({ tenantId: 't1', sessionKey: 'py-b', claimEpoch: 1, baseDir });
      writeFileSync(join(sessionRoot, s2.sessionId, 'work', 'calc.py'), 'def base_fn():\n    return 1\n\ndef fn_b():\n    return 3\n', 'utf8');
      const archB = await mgr.exportSessionArchive({ tenantId: 't1', sessionId: s2.sessionId, claimEpoch: 1 });

      const merged = await mgr.openSession({
        tenantId: 't1',
        sessionKey: 'py-merged',
        claimEpoch: 1,
        baseDir,
        applyArchives: [archA, archB],
        archiveConflictStrategy: 'ast-merge-3way',
      });
      assert.equal(mergerCalled, 1);
      const mergedPy = readFileSync(join(sessionRoot, merged.sessionId, 'work', 'calc.py'), 'utf8');
      assert.match(mergedPy, /def fn_a/);
      assert.match(mergedPy, /def fn_b/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('runs jj without blocking the event loop while a session is opened and taken over', async () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-jj-async-'));
    const savedPath = process.env.PATH;
    try {
      const baseDir = join(root, 'base');
      const binDir = join(root, 'bin');
      mkdirSync(baseDir, { recursive: true });
      mkdirSync(binDir, { recursive: true });
      writeFileSync(join(baseDir, 'code.js'), 'export const x = 1;\n', 'utf8');
      // A slow stand-in for jj on PATH: every call takes 300ms.
      const log = join(root, 'jj-calls.log');
      writeFileSync(
        join(binDir, 'jj'),
        [
          '#!/bin/sh',
          `printf '%s\\n' "$*" >> '${log}'`,
          'sleep 0.3',
          'case "$1" in',
          '  --version) echo "jj 0.0.0-fake" ;;',
          '  git) mkdir -p .jj ;;',
          '  op) if [ "$2" = log ]; then echo op_fake_1; else echo restored; fi ;;',
          'esac',
          'exit 0',
          '',
        ].join('\n'),
        'utf8'
      );
      chmodSync(join(binDir, 'jj'), 0o755);
      process.env.PATH = `${binDir}:${savedPath ?? '/usr/bin:/bin'}`;

      const mgr = createSessionManager(
        {
          sessionRootDir: join(root, 'sessions'),
          sessionTtlMs: 60_000,
          maxSessionArchiveBytes: 1 << 20,
          maxSessionFiles: 1000,
          defaultImage: 'node:22-alpine',
          allowWritableMounts: false,
          allowedMountRoots: [root],
          workspaces: {},
          clock: { nowMs: () => Date.now(), nowIso: () => new Date().toISOString() },
        },
        { stopSession: async () => {}, execCommand: async () => okResult() }
      );

      let ticks = 0;
      const ticker = setInterval(() => {
        ticks++;
      }, 20);
      try {
        const h1 = await mgr.openSession({ tenantId: 't1', sessionKey: 'jj', claimEpoch: 1, baseDir, vcsMode: 'jj' });
        const afterOpen = ticks;
        // Three jj calls of 300ms each: a synchronous spawn would have let no timer run.
        assert.ok(afterOpen >= 15, `the event loop ran only ${afterOpen} ticks during the open`);
        await mgr.openSession({ tenantId: 't1', sessionKey: 'jj', claimEpoch: 2, baseDir, vcsMode: 'jj' });
        assert.ok(ticks - afterOpen >= 5, 'the takeover restore ran without blocking either');
        assert.equal(h1.claimEpoch, 1);
      } finally {
        clearInterval(ticker);
      }
      assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), [
        '--version',
        'git init --colocate',
        'op log --no-graph -T id ++ "\\n" -n 1',
        'op restore op_fake_1',
      ]);
    } finally {
      process.env.PATH = savedPath;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('snapshot pool shared by several processes', () => {
  it('a clone whose pool entry another process evicts still yields the whole base tree', async () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-pool-evict-'));
    const stopFile = join(root, 'stop');
    let evictor: ReturnType<typeof spawn> | undefined;
    try {
      const poolDir = join(root, 'pool');
      const baseA = join(root, 'base-a');
      for (let d = 0; d < 12; d++) {
        mkdirSync(join(baseA, `dir${d}`), { recursive: true });
        for (let f = 0; f < 10; f++) writeFileSync(join(baseA, `dir${d}`, `f${f}.txt`), `${d}/${f}`, 'utf8');
      }
      const bases = [join(root, 'base-b1'), join(root, 'base-b2')];
      for (const b of bases) {
        mkdirSync(b, { recursive: true });
        writeFileSync(join(b, 'only.txt'), b, 'utf8');
      }
      const expected = scanTree(baseA);

      // Another worker that keeps one pool entry (maxEntries 1) and alternates between two bases, so
      // every call of it evicts every other entry, base A's included, as fast as it can.
      const poolModule = fileURLToPath(new URL('../src/snapshot-pool.js', import.meta.url));
      evictor = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `const { materializeFromSnapshotPool } = await import(${JSON.stringify(poolModule)});
           const { existsSync, mkdirSync, rmSync } = await import('node:fs');
           const [poolDir, b1, b2, scratch, stopFile] = process.argv.slice(1);
           const until = Date.now() + 20000;
           process.stdout.write('ready\\n');
           for (let i = 0; !existsSync(stopFile) && Date.now() < until; i++) {
             const dest = scratch + '/d' + (i % 2);
             rmSync(dest, { recursive: true, force: true });
             mkdirSync(dest, { recursive: true });
             materializeFromSnapshotPool(i % 2 ? b1 : b2, dest, {
               strategy: 'auto', poolDir, maxEntries: 1, excludeDirs: new Set(), excludePatterns: [],
             });
           }`,
          poolDir,
          bases[0]!,
          bases[1]!,
          join(root, 'evictor-scratch'),
          stopFile,
        ],
        { stdio: ['ignore', 'pipe', 'inherit'] }
      );
      const child = evictor;
      const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
      await new Promise<void>((resolve, reject) => {
        child.stdout!.on('data', (chunk: Buffer) => {
          if (chunk.toString('utf8').includes('ready')) resolve();
        });
        child.once('exit', (code) => reject(new Error(`evictor exited early (${String(code)})`)));
      });

      for (let i = 0; i < 8; i++) {
        const dest = join(root, 'sessions', `s${i}`);
        mkdirSync(dest, { recursive: true });
        const result = materializeFromSnapshotPool(baseA, dest, {
          strategy: 'auto',
          poolDir,
          maxEntries: 8,
          excludeDirs: new Set(),
          excludePatterns: [],
        });
        const got = scanTree(dest);
        assert.equal(got.length, expected.length, `clone ${i} has ${got.length} of ${expected.length} files`);
        assert.equal(computeTreeDigest(got), computeTreeDigest(expected));
        assert.equal(result.digestSha256, computeTreeDigest(expected));
      }
      writeFileSync(stopFile, '', 'utf8');
      assert.equal(await exited, 0, 'the evicting worker never failed either');
    } finally {
      writeFileSync(stopFile, '', 'utf8');
      evictor?.kill('SIGKILL');
      rmSync(root, { recursive: true, force: true });
    }
  });
});
