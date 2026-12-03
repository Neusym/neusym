import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { CODE_FENCE_STALE, type RunnerExecResult } from '@neusym/contract-runner';
import { createSessionManager } from '../src/sessions.js';

const codeOf = (err: unknown): unknown => (err as { code?: unknown } | null)?.code;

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
});

describe('runner sessions: an open request is read once', () => {
  it('lays a mount out at the target it checked, even when the target reads differently later', async () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-ses-read-once-'));
    try {
      const baseDir = join(root, 'base');
      const ref = join(root, 'ref');
      const victim = join(root, 'victim');
      mkdirSync(baseDir);
      mkdirSync(ref);
      mkdirSync(victim);
      writeFileSync(join(baseDir, 'a.txt'), 'a', 'utf8');
      writeFileSync(join(ref, 'r.txt'), 'ref', 'utf8');
      writeFileSync(join(victim, 'keep.txt'), 'host file', 'utf8');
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
          stopSession: async () => {},
          execCommand: async () => {
            throw new Error('not run');
          },
        }
      );
      // "ref" the first time; from <root>/sessions/<id>/work, "../../../victim" (<root>/victim) after that.
      let reads = 0;
      const mount = {
        hostPath: ref,
        readOnly: true,
        get target() {
          return reads++ === 0 ? 'ref' : '../../../victim';
        },
      };
      const handle = await manager.openSession({ tenantId: 't1', sessionKey: 'k', claimEpoch: 1, baseDir, mounts: [mount] });
      assert.equal(readFileSync(join(victim, 'keep.txt'), 'utf8'), 'host file', 'a host folder was emptied');
      const meta = JSON.parse(readFileSync(join(root, 'sessions', handle.sessionId, 'meta.json'), 'utf8')) as {
        relativeMountTargets: string[];
      };
      assert.deepEqual(meta.relativeMountTargets, ['ref']);
      await manager.closeSession({ tenantId: 't1', sessionId: handle.sessionId, claimEpoch: 1 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
