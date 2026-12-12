import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CODE_RUNNER_VCS_UNAVAILABLE, computeTreeDigest, type RunnerExecResult } from '@neusym/contract-runner';
import { scanTree } from '../src/session-tree.js';
import { materializeFromSnapshotPool, sweepSnapshotPool } from '../src/snapshot-pool.js';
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

  it('leaves a link named like an ignored folder (node_modules -> installed dependencies) out of the session tree, under every snapshot strategy', async () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-ignored-links-'));
    try {
      const baseDir = join(root, 'base');
      mkdirSync(join(baseDir, 'src'), { recursive: true });
      mkdirSync(join(baseDir, 'packages', 'app'), { recursive: true });
      writeFileSync(join(baseDir, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
      // The usual way to point a tree at installed dependencies: a link in place of the folder.
      symlinkSync('.deps/node_modules', join(baseDir, 'node_modules'));
      symlinkSync('../../.deps/app', join(baseDir, 'packages', 'app', 'node_modules'));
      const digests: string[] = [];
      for (const snapshotStrategy of ['copy', 'auto'] as const) {
        const sessionRoot = join(root, `sessions-${snapshotStrategy}`);
        const mgr = createSessionManager(
          {
            sessionRootDir: sessionRoot,
            sessionTtlMs: 60_000,
            maxSessionArchiveBytes: 1 << 20,
            maxSessionFiles: 1000,
            defaultImage: 'node:22-alpine',
            allowWritableMounts: false,
            allowedMountRoots: [root],
            snapshotStrategy,
            workspaces: {},
            clock: { nowMs: () => Date.now(), nowIso: () => new Date().toISOString() },
          },
          { stopSession: async () => {}, execCommand: async () => okResult() }
        );
        const ses = await mgr.openSession({ tenantId: 't1', sessionKey: `links-${snapshotStrategy}`, claimEpoch: 1, baseDir });
        digests.push(ses.baseDigestSha256);
        const work = join(sessionRoot, ses.sessionId, 'work');
        // The session still has the links, so the agent's tools find the dependencies.
        assert.equal(readlinkSync(join(work, 'node_modules')), '.deps/node_modules', snapshotStrategy);
        writeFileSync(join(work, 'src', 'a.ts'), 'export const a = 2;\n', 'utf8');
        // A link the agent makes itself during the run is left out the same way.
        mkdirSync(join(work, 'tools'), { recursive: true });
        symlinkSync('../.deps/tools', join(work, 'tools', 'node_modules'));
        const archive = await mgr.exportSessionArchive({ tenantId: 't1', sessionId: ses.sessionId, claimEpoch: 1 });
        assert.deepEqual(archive.entries.map((e) => `${e.kind} ${e.path}`), ['file src/a.ts'], snapshotStrategy);
      }
      // Both strategies describe the same base tree.
      assert.equal(digests[0], digests[1]);
      assert.equal(digests[0], computeTreeDigest(scanTree(baseDir)));
      assert.deepEqual(scanTree(baseDir).map((e) => e.path), ['src/a.ts']);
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
  it('sweeps what stopped processes left: old builds and half-done evictions, never a build still running', async () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-pool-sweep-'));
    try {
      const sessionRootDir = join(root, 'sessions');
      const poolDir = join(sessionRootDir, '.snapshot-pool');
      const leftovers = () => readdirSync(poolDir).sort();
      const leave = () => {
        const crashed = join(poolDir, '.tmp-4242-aaaaaaaaaaaa');
        mkdirSync(join(crashed, 'tree'), { recursive: true });
        writeFileSync(join(crashed, 'tree', 'half.txt'), 'half', 'utf8');
        const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000);
        utimesSync(crashed, twoHoursAgo, twoHoursAgo);
        mkdirSync(join(poolDir, '.tmp-4343-bbbbbbbbbbbb', 'tree'), { recursive: true });
        mkdirSync(join(poolDir, '.evicting-4444-cccccccccccc', 'tree'), { recursive: true });
      };

      // On its own: the old build and the eviction go, the fresh build stays.
      leave();
      sweepSnapshotPool(poolDir);
      assert.deepEqual(leftovers(), ['.tmp-4343-bbbbbbbbbbbb']);

      // The session reaper sweeps the pool too (here at its default place under the session root).
      rmSync(poolDir, { recursive: true, force: true });
      leave();
      const mgr = createSessionManager(
        {
          sessionRootDir,
          sessionTtlMs: 3_600_000,
          maxSessionArchiveBytes: 1 << 20,
          maxSessionFiles: 1000,
          defaultImage: 'node:22-alpine',
          allowWritableMounts: false,
          workspaces: {},
          clock: { nowMs: () => Date.now(), nowIso: () => new Date().toISOString() },
        },
        { stopSession: async () => {}, execCommand: async () => okResult() }
      );
      await mgr.reapExpiredSessions();
      assert.deepEqual(leftovers(), ['.tmp-4343-bbbbbbbbbbbb']);

      // And so does a new pool entry.
      rmSync(poolDir, { recursive: true, force: true });
      leave();
      const base = join(root, 'base');
      mkdirSync(base);
      writeFileSync(join(base, 'a.txt'), 'a', 'utf8');
      const dest = join(root, 'dest');
      mkdirSync(dest);
      const made = materializeFromSnapshotPool(base, dest, {
        strategy: 'auto',
        poolDir,
        maxEntries: 4,
        excludeDirs: new Set(),
        excludePatterns: [],
      });
      assert.deepEqual(leftovers(), ['.tmp-4343-bbbbbbbbbbbb', made.cacheKey]);
      assert.deepEqual(readdirSync(join(poolDir, made.cacheKey)).sort(), ['base-entries.json', 'digest.txt', 'tree']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('never publishes a build that a sweep moved away while it was being copied', () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-pool-swept-build-'));
    try {
      const poolDir = join(root, 'pool');
      const base = join(root, 'base');
      mkdirSync(join(base, 'src'), { recursive: true });
      writeFileSync(join(base, 'a.txt'), 'a', 'utf8');
      writeFileSync(join(base, 'src', 'b.txt'), 'b', 'utf8');
      const expected = scanTree(base);
      const dest = join(root, 'dest');
      mkdirSync(dest);
      const result = materializeFromSnapshotPool(base, dest, {
        strategy: 'auto',
        poolDir,
        maxEntries: 4,
        excludeDirs: new Set(),
        excludePatterns: [],
        // What a sweep does to a build it takes for a crashed one, and what the copy then does: the
        // folder is moved away, and the copy recreates part of it (without the files already copied).
        beforePublish: (buildDir) => {
          renameSync(buildDir, join(poolDir, '.evicting-swept'));
          mkdirSync(join(buildDir, 'tree', 'src'), { recursive: true });
          writeFileSync(join(buildDir, 'tree', 'src', 'b.txt'), 'b', 'utf8');
          writeFileSync(join(buildDir, 'base-entries.json'), JSON.stringify(expected), 'utf8');
          writeFileSync(join(buildDir, 'digest.txt'), `${computeTreeDigest(expected)}\n`, 'utf8');
        },
      });
      assert.equal(result.poolHit, false);
      assert.equal(result.digestSha256, computeTreeDigest(expected));
      assert.equal(computeTreeDigest(scanTree(dest)), computeTreeDigest(expected), 'the session still gets the whole base');
      assert.deepEqual(
        readdirSync(poolDir).filter((n) => !n.startsWith('.')),
        [],
        'the partial tree was published as a pool entry'
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
