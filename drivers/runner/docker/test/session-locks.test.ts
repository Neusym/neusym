import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import {
  CODE_FENCE_STALE,
  CODE_SESSION_BUSY,
  type RunnerExecResult,
} from '@neusym/contract-runner';
import { readFileLockOwner, tryAcquireFileLock } from '../src/file-lock.js';
import { createSessionManager, type SessionExecutionHooks, type SessionManagerConfig } from '../src/sessions.js';

const codeOf = (err: unknown): unknown => (err as { code?: unknown } | null)?.code;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const fileLockModule = fileURLToPath(new URL('../src/file-lock.js', import.meta.url));
const sessionsModule = fileURLToPath(new URL('../src/sessions.js', import.meta.url));

const okResult = (exitCode: number | null = 0): RunnerExecResult => ({
  exitCode,
  stdout: '',
  stderr: '',
  stdoutTruncated: false,
  stderrTruncated: false,
  timedOut: false,
  durationMs: 0,
});

function managerConfig(root: string): SessionManagerConfig {
  return {
    sessionRootDir: join(root, 'sessions'),
    sessionTtlMs: 3_600_000,
    maxSessionArchiveBytes: 1 << 20,
    maxSessionFiles: 1000,
    defaultImage: 'node:22-alpine',
    allowedMountRoots: [root],
    allowWritableMounts: false,
    workspaces: {},
    clock: { nowMs: () => Date.now(), nowIso: () => new Date().toISOString() },
  };
}

/** A command that runs until `finish()` is called; stand-in for a container another worker started. */
function gatedCommand() {
  let finish!: () => void;
  let started!: () => void;
  const startedP = new Promise<void>((resolve) => {
    started = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const hooks: SessionExecutionHooks = {
    stopSession: async () => {},
    execCommand: async (_meta, workDir, _request, assertStillHeld) => {
      assertStillHeld();
      writeFileSync(join(workDir, 'running.txt'), 'command was here', 'utf8');
      started();
      await gate;
      return okResult(0);
    },
  };
  return { hooks, finish, started: startedP };
}

function makeRoot(prefix: string): { root: string; baseDir: string } {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const baseDir = join(root, 'base');
  mkdirSync(baseDir);
  writeFileSync(join(baseDir, 'a.txt'), 'a', 'utf8');
  return { root, baseDir };
}

describe('file locks shared by runner processes', () => {
  it('refuses a live holder, takes over a crashed one, and ages out a holder on another host', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-file-lock-'));
    try {
      const lockPath = join(dir, 'locks', 'x.busy');
      const timing = { staleMs: 60_000, heartbeatMs: 5_000 };

      const held = tryAcquireFileLock(lockPath, timing, { epoch: 1 });
      assert.ok(held, 'a free lock is taken');
      assert.equal(tryAcquireFileLock(lockPath, timing), undefined, 'a live holder keeps it');
      assert.deepEqual(readFileLockOwner(lockPath)?.data, { epoch: 1 });
      held.release();
      assert.equal(existsSync(lockPath), false, 'release removes the file');

      // A process that took the lock and died without releasing it.
      const crashed = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `const { tryAcquireFileLock } = await import(${JSON.stringify(fileLockModule)});
           if (!tryAcquireFileLock(${JSON.stringify(lockPath)}, { staleMs: 60000 })) process.exit(2);
           process.exit(0);`,
        ],
        { stdio: 'inherit' }
      );
      assert.equal(crashed.status, 0);
      assert.ok(existsSync(lockPath), 'the crashed holder left its lock file');
      const taken = tryAcquireFileLock(lockPath, timing);
      assert.ok(taken, "a lock whose process is gone is taken over at once");
      taken.release();

      // A holder on another host (or container): its pid means nothing here, only the file's age.
      writeFileSync(
        lockPath,
        JSON.stringify({ pid: 1, host: 'some-other-host', token: 'remote', acquiredAtMs: Date.now() }),
        'utf8'
      );
      assert.equal(tryAcquireFileLock(lockPath, timing), undefined, 'a fresh remote lock is respected');
      const old = new Date(Date.now() - 120_000);
      utimesSync(lockPath, old, old);
      const afterAge = tryAcquireFileLock(lockPath, timing);
      assert.ok(afterAge, 'a remote lock untouched for longer than staleMs is taken over');
      afterAge.release();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps a held lock fresh with its heartbeat', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-file-lock-hb-'));
    try {
      const lockPath = join(dir, 'x.busy');
      const held = tryAcquireFileLock(lockPath, { staleMs: 300, heartbeatMs: 50 });
      assert.ok(held);
      await sleep(700);
      // Same pid, so only the age could make it stale; the heartbeat kept it young.
      assert.equal(tryAcquireFileLock(lockPath, { staleMs: 300 }), undefined);
      held.release();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('runner sessions shared by several worker processes', () => {
  it('a second worker gets SESSION_BUSY while the first runs a command, and runs once it ends', async () => {
    const { root, baseDir } = makeRoot('neusym-ses-busy-');
    try {
      const first = gatedCommand();
      const workerA = createSessionManager(managerConfig(root), first.hooks);
      const workerB = createSessionManager(managerConfig(root), {
        stopSession: async () => {},
        execCommand: async () => okResult(7),
      });
      const h = await workerA.openSession({ tenantId: 't1', sessionKey: 'k', claimEpoch: 1, baseDir });
      const running = workerA.execInSession({ tenantId: 't1', sessionId: h.sessionId, claimEpoch: 1, command: 'run' });
      await first.started;

      const call = { tenantId: 't1', sessionId: h.sessionId, claimEpoch: 1 };
      await assert.rejects(workerB.execInSession({ ...call, command: 'run' }), (err) => codeOf(err) === CODE_SESSION_BUSY);
      await assert.rejects(workerB.exportSessionArchive(call), (err) => codeOf(err) === CODE_SESSION_BUSY);

      first.finish();
      assert.equal((await running).exitCode, 0);
      assert.equal((await workerB.execInSession({ ...call, command: 'run' })).exitCode, 7);
      await workerB.closeSession(call);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('a takeover by another worker waits for the old epoch\'s command before it resets the tree', async () => {
    const { root, baseDir } = makeRoot('neusym-ses-takeover-');
    try {
      const first = gatedCommand();
      const workerA = createSessionManager(managerConfig(root), first.hooks);
      // Worker B cannot reach A's command (it is A's child), so its stop does nothing.
      const workerB = createSessionManager(managerConfig(root), {
        stopSession: async () => {},
        execCommand: async () => okResult(0),
      });
      const h = await workerA.openSession({ tenantId: 't1', sessionKey: 'k', claimEpoch: 1, baseDir });
      const running = workerA.execInSession({ tenantId: 't1', sessionId: h.sessionId, claimEpoch: 1, command: 'run' });
      await first.started;

      let opened = false;
      const takeover = workerB
        .openSession({ tenantId: 't1', sessionKey: 'k', claimEpoch: 2, baseDir })
        .then((handle) => {
          opened = true;
          return handle;
        });
      await sleep(150);
      const sessionDir = join(root, 'sessions', h.sessionId);
      assert.equal(opened, false, 'the takeover waits for the running command');
      assert.equal(readFileSync(join(sessionDir, 'work', 'running.txt'), 'utf8'), 'command was here');
      assert.equal(JSON.parse(readFileSync(join(sessionDir, 'meta.json'), 'utf8')).claimEpoch, 2, 'but claims first');

      first.finish();
      await running;
      const h2 = await takeover;
      assert.equal(h2.claimEpoch, 2);
      assert.equal(existsSync(join(sessionDir, 'work', 'running.txt')), false, 'the reset came after the command');
      assert.equal(readFileSync(join(sessionDir, 'work', 'a.txt'), 'utf8'), 'a');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('an open never writes its epoch over a higher one another process claimed', async () => {
    const { root, baseDir } = makeRoot('neusym-ses-claim-');
    try {
      const hooks: SessionExecutionHooks = { stopSession: async () => {}, execCommand: async () => okResult() };
      const worker = createSessionManager(managerConfig(root), hooks);
      const h1 = await worker.openSession({ tenantId: 't1', sessionKey: 'k', claimEpoch: 1, baseDir });
      const sessionDir = join(root, 'sessions', h1.sessionId);
      const metaPath = join(sessionDir, 'meta.json');

      // Another process is between reading the meta and writing its epoch-3 claim.
      const otherProcess = tryAcquireFileLock(join(root, 'sessions', '.locks', `${h1.sessionId}.claim`), {
        staleMs: 10_000,
      });
      assert.ok(otherProcess);
      const open2 = worker.openSession({ tenantId: 't1', sessionKey: 'k', claimEpoch: 2, baseDir });
      await sleep(50);
      const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
      writeFileSync(metaPath, JSON.stringify({ ...meta, claimEpoch: 3, takeoverPending: true }), 'utf8');
      otherProcess.release();

      await assert.rejects(open2, (err) => codeOf(err) === CODE_FENCE_STALE);
      assert.equal(JSON.parse(readFileSync(metaPath, 'utf8')).claimEpoch, 3, 'epoch 3 stays');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('a new session claimed by a higher epoch while its tree is built is left to that holder', async () => {
    const { root, baseDir } = makeRoot('neusym-ses-persist-');
    try {
      let metaPath = '';
      const hooks: SessionExecutionHooks = {
        stopSession: async () => {},
        execCommand: async () => okResult(),
        // Runs while the tree is built: another process claims epoch 2 right then.
        prepareRelativeMounts: (workDir) => {
          metaPath = join(workDir, '..', 'meta.json');
          const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
          writeFileSync(metaPath, JSON.stringify({ ...meta, claimEpoch: 2 }), 'utf8');
        },
      };
      const worker = createSessionManager(managerConfig(root), hooks);
      await assert.rejects(
        worker.openSession({ tenantId: 't1', sessionKey: 'k', claimEpoch: 1, baseDir }),
        (err) => codeOf(err) === CODE_FENCE_STALE
      );
      const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
      assert.equal(meta.claimEpoch, 2, 'the epoch-1 tree was never written over the epoch-2 claim');
      assert.equal(meta.takeoverPending, true, 'and its folder was not removed with the failed open');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('a worker process that dies mid-command leaves no lock that blocks the session', async () => {
    const { root, baseDir } = makeRoot('neusym-ses-crash-');
    let child: ReturnType<typeof spawn> | undefined;
    try {
      const hooks: SessionExecutionHooks = { stopSession: async () => {}, execCommand: async () => okResult(5) };
      const worker = createSessionManager(managerConfig(root), hooks);
      const h = await worker.openSession({ tenantId: 't1', sessionKey: 'k', claimEpoch: 1, baseDir });

      child = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `const { createSessionManager } = await import(${JSON.stringify(sessionsModule)});
           const config = JSON.parse(process.argv[1]);
           config.clock = { nowMs: () => Date.now(), nowIso: () => new Date().toISOString() };
           const mgr = createSessionManager(config, {
             stopSession: async () => {},
             execCommand: async () => { process.stdout.write('ready\\n'); setInterval(() => {}, 1000); await new Promise(() => {}); },
           });
           await mgr.execInSession({ tenantId: 't1', sessionId: ${JSON.stringify(h.sessionId)}, claimEpoch: 1, command: 'run' });`,
          JSON.stringify({ ...managerConfig(root), clock: undefined }),
        ],
        { stdio: ['ignore', 'pipe', 'inherit'] }
      );
      const worker2 = child;
      const exited = new Promise<void>((resolve) => worker2.once('exit', () => resolve()));
      await new Promise<void>((resolve, reject) => {
        worker2.stdout!.on('data', (chunk: Buffer) => {
          if (chunk.toString('utf8').includes('ready')) resolve();
        });
        worker2.once('exit', (code) => reject(new Error(`worker exited early (${String(code)})`)));
      });

      const call = { tenantId: 't1', sessionId: h.sessionId, claimEpoch: 1, command: 'run' };
      await assert.rejects(worker.execInSession(call), (err) => codeOf(err) === CODE_SESSION_BUSY);
      worker2.kill('SIGKILL');
      await exited;
      assert.equal((await worker.execInSession(call)).exitCode, 5, "the dead worker's lock no longer counts");
    } finally {
      child?.kill('SIGKILL');
      rmSync(root, { recursive: true, force: true });
    }
  });
});
