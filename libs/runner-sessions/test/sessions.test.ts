import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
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

describe('runner sessions: a closed folder that cannot be deleted (no Docker needed)', () => {
  const setup = () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-ses-undeletable-'));
    const baseDir = join(root, 'base');
    const sessionRootDir = join(root, 'sessions');
    mkdirSync(baseDir);
    writeFileSync(join(baseDir, 'a.txt'), 'a', 'utf8');
    let nowMs = 1_767_225_600_000;
    const manager = createSessionManager(
      {
        sessionRootDir,
        sessionTtlMs: 60_000,
        maxSessionArchiveBytes: 1 << 20,
        maxSessionFiles: 1000,
        defaultImage: 'node:22-alpine',
        allowedMountRoots: [root],
        allowWritableMounts: false,
        workspaces: {},
        clock: { nowMs: () => nowMs, nowIso: () => new Date(nowMs).toISOString() },
      },
      {
        stopSession: async () => undefined,
        execCommand: async () => {
          throw new Error('no command runs here');
        },
      }
    );
    const open = (sessionKey: string) => manager.openSession({ tenantId: 't1', sessionKey, claimEpoch: 1, baseDir });
    const close = (sessionId: string) => manager.closeSession({ tenantId: 't1', sessionId, claimEpoch: 1 });
    const workDir = (sessionId: string) => join(sessionRootDir, sessionId, 'work');
    const closing = () => readdirSync(sessionRootDir).filter((n) => n.startsWith('.closing-'));
    return { root, sessionRootDir, manager, open, close, workDir, closing, pass: (ms: number) => (nowMs += ms) };
  };

  it('deletes a folder that Docker Desktop left marked "deny delete"', { skip: process.platform !== 'darwin' && 'macOS ACLs only' }, async () => {
    const s = setup();
    const outside = join(s.root, 'outside');
    try {
      const handle = await s.open('k');
      const mountpoint = join(s.workDir(handle.sessionId), '.deps');
      mkdirSync(mountpoint);
      mkdirSync(outside);
      symlinkSync(outside, join(s.workDir(handle.sessionId), 'link'));
      symlinkSync(join(s.root, 'nowhere'), join(s.workDir(handle.sessionId), 'dangling'));
      // What Docker Desktop puts on a mountpoint it made, and never lifts once the folder was renamed.
      const deny = `${userInfo().username} deny delete`;
      for (const dir of [mountpoint, outside]) execFileSync('/bin/chmod', ['+a', deny, dir]);
      await s.close(handle.sessionId);
      assert.deepEqual(s.closing(), [], 'nothing is left behind');
      const acl = execFileSync('/bin/ls', ['-lde', outside], { encoding: 'utf8' });
      assert.match(acl, /deny delete/, 'a folder a link points to keeps its own ACL');
    } finally {
      execFileSync('/bin/chmod', ['-RN', s.root]);
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  it('a folder that still cannot be deleted stops neither the reaper nor a new session', { skip: process.getuid?.() === 0 && 'root deletes anything' }, async () => {
    const s = setup();
    try {
      const stuck = await s.open('stuck');
      const held = join(s.workDir(stuck.sessionId), 'held');
      mkdirSync(held);
      writeFileSync(join(held, 'f'), 'x');
      chmodSync(held, 0o500);
      await s.close(stuck.sessionId);
      assert.equal(s.closing().length, 1);
      const expired = await s.open('expired');
      s.pass(120_000);
      // Every open sweeps first; the folder nobody can delete must not make it fail.
      const next = await s.open('next');
      assert.equal(existsSync(s.workDir(next.sessionId)), true);
      assert.equal(existsSync(s.workDir(expired.sessionId)), false, 'the sweep went on to the expired session');
      assert.equal(s.closing().length, 1, 'the stuck folder waits for a later sweep');
      chmodSync(join(s.sessionRootDir, s.closing()[0]!, 'work', 'held'), 0o700);
      await s.manager.reapExpiredSessions();
      assert.deepEqual(s.closing(), []);
    } finally {
      for (const name of s.closing()) {
        const held = join(s.sessionRootDir, name, 'work', 'held');
        if (existsSync(held)) chmodSync(held, 0o700);
      }
      rmSync(s.root, { recursive: true, force: true });
    }
  });
});
