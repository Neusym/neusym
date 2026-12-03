import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { RunnerExecResult } from '@neusym/contract-runner';
import { createDockerRunnerDriver } from '../src/index.js';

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
});
