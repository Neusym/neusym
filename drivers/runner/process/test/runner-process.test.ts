import assert from 'node:assert/strict';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  buildRunnerContractCases,
  buildRunnerSessionContractCases,
  CODE_FENCE_STALE,
  type RunnerMountSpec,
} from '@neusym/contract-runner';
import { applySessionArchiveToDir } from '@neusym/lib-runner-sessions';
import { createProcessRunnerDriver } from '../src/index.js';

describe('@neusym/driver-runner-process (runner@1 contract)', () => {
  for (const tc of buildRunnerContractCases(() => ({
    runner: createProcessRunnerDriver({ testOnly: true }),
  }))) {
    it(tc.name, async () => {
      await tc.run();
    });
  }

  it('refuses testOnly: false and bounds captured output bytes', async () => {
    assert.throws(() => createProcessRunnerDriver({ testOnly: false }), /test-only/i);

    const runner = createProcessRunnerDriver({ testOnly: true });
    const res = await runner.exec({
      command: process.execPath,
      args: ['-e', 'process.stdout.write("x".repeat(500))'],
      maxOutputBytes: 64,
    });
    assert.equal(res.exitCode, 0);
    assert.equal(res.stdout.length, 64);
    assert.equal(res.stdoutTruncated, true);

    // Symlink inside workspace must NOT be followed during extractPatch
    const symRes = await runner.exec({
      command: process.execPath,
      args: [
        '-e',
        'const fs=require("node:fs"); fs.symlinkSync("/etc/hosts", "leak.txt"); fs.writeFileSync("real.txt", "safe");',
      ],
      extractPatch: true,
    });
    assert.equal(symRes.exitCode, 0);
    assert.ok(symRes.patches?.some((p) => p.path === 'real.txt' && p.content === 'safe'));
    assert.ok(!symRes.patches?.some((p) => p.path === 'leak.txt'), 'symlink must never be extracted into patches');
  });

  it('snapshots named workspaces, excludes secrets, isolates relative RO mounts, diffs patches, and enforces mount checks', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'neusym-proc-ws-'));
    try {
      const allowedRoot = join(tmpRoot, 'allowed');
      const outsideRoot = join(tmpRoot, 'outside');
      const repoDir = join(allowedRoot, 'src-tree');
      const roLibDir = join(allowedRoot, 'ro-lib');
      mkdirSync(join(repoDir, 'sub'), { recursive: true });
      mkdirSync(roLibDir, { recursive: true });
      mkdirSync(outsideRoot, { recursive: true });

      writeFileSync(join(repoDir, 'sub', 'code.txt'), 'v1', 'utf8');
      writeFileSync(join(repoDir, '.env'), 'SECRET=1', 'utf8');
      writeFileSync(join(repoDir, '.env.example'), 'SECRET=placeholder', 'utf8');
      writeFileSync(join(repoDir, 'cert.pem'), 'PEM_SECRET', 'utf8');
      writeFileSync(join(roLibDir, 'lib.txt'), 'from-ro-lib', 'utf8');
      symlinkSync('/etc/hosts', join(repoDir, 'ext-link.txt'));

      const runner = createProcessRunnerDriver({
        testOnly: true,
        maxPatchFileBytes: 1024,
        maxPatchTotalBytes: 2048,
        allowedMountRoots: [allowedRoot],
        workspaces: {
          'src-tree': {
            baseDir: repoDir,
            mounts: [{ hostPath: roLibDir, target: 'vendor/lib', readOnly: true }],
          },
        },
      });

      const res = await runner.exec({
        workspace: 'src-tree',
        cwd: 'sub',
        files: {
          // Attempting to stage a file inside the RO mount target must be overwritten by the RO mount snapshot
          'vendor/lib/injected.txt': 'should-not-stick',
        },
        command: process.execPath,
        args: [
          '-e',
          [
            "const fs = require('node:fs');",
            "const out = {",
            "  envExists: fs.existsSync('../.env'),",
            "  envExampleExists: fs.existsSync('../.env.example'),",
            "  pemExists: fs.existsSync('../cert.pem'),",
            "  linkExists: fs.existsSync('../ext-link.txt'),",
            "  roLib: fs.readFileSync('../vendor/lib/lib.txt', 'utf8'),",
            "  injectedExists: fs.existsSync('../vendor/lib/injected.txt'),",
            "  code: fs.readFileSync('code.txt', 'utf8')",
            "};",
            "fs.writeFileSync('code.txt', 'v2');",
            "fs.writeFileSync('../vendor/lib/lib.txt', 'mutated-in-sandbox');",
            "console.log(JSON.stringify(out));",
          ].join(' '),
        ],
        extractPatch: true,
      });

      assert.equal(res.exitCode, 0, res.stderr);
      const parsed = JSON.parse(res.stdout.trim()) as {
        envExists: boolean;
        envExampleExists: boolean;
        pemExists: boolean;
        linkExists: boolean;
        roLib: string;
        injectedExists: boolean;
        code: string;
      };
      assert.deepEqual(parsed, {
        envExists: false,
        envExampleExists: true,
        pemExists: false,
        linkExists: false,
        roLib: 'from-ro-lib',
        injectedExists: false,
        code: 'v1',
      });
      // Host repo and RO lib on disk stay untouched
      assert.equal(readFileSync(join(repoDir, 'sub', 'code.txt'), 'utf8'), 'v1');
      assert.equal(readFileSync(join(roLibDir, 'lib.txt'), 'utf8'), 'from-ro-lib');
      // Patch includes sub/code.txt only, never vendor/lib
      assert.deepEqual(res.patches, [{ path: 'sub/code.txt', kind: 'modified', content: 'v2' }]);

      // Truncation reporting
      const bigRes = await runner.exec({
        command: process.execPath,
        args: ['-e', "require('node:fs').writeFileSync('big.txt', 'B'.repeat(1500))"],
        extractPatch: true,
      });
      assert.equal(bigRes.patchesTruncated, true);
      assert.deepEqual(bigRes.patches, []);

      // Security rejections
      await assert.rejects(
        () =>
          runner.exec({
            baseDir: repoDir,
            mounts: [{ hostPath: roLibDir, target: 'vendor/lib', readOnly: false }],
            command: process.execPath,
          }),
        /writable mounts/i
      );
      await assert.rejects(
        () =>
          runner.exec({
            baseDir: repoDir,
            mounts: [{ hostPath: roLibDir, target: '/cache/lib', readOnly: true }],
            command: process.execPath,
          }),
        /workspace-relative/i
      );
      await assert.rejects(
        () => runner.exec({ baseDir: outsideRoot, command: process.execPath }),
        /outside allowedMountRoots/
      );
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('review #36/#43: oversized files are truncated without being read, and non-finite limits fall back', async () => {
    const runner = createProcessRunnerDriver({ testOnly: true, maxPatchFileBytes: 16 });
    const res = await runner.exec({
      command: process.execPath,
      args: [
        '-e',
        // A sparse file past what readFileSync can load, a changed oversized file, and a small one.
        'const fs=require("node:fs"); fs.writeFileSync("huge.bin",""); fs.truncateSync("huge.bin", 2**31+1);' +
          ' fs.writeFileSync("edited.txt","z".repeat(64)); fs.writeFileSync("small.txt","ok");' +
          ' process.stdout.write("x".repeat(300000));',
      ],
      files: { 'kept.txt': 'x'.repeat(64), 'edited.txt': 'y'.repeat(64) },
      extractPatch: true,
      maxOutputBytes: Number.NaN,
    });
    assert.equal(res.exitCode, 0);
    assert.deepEqual(
      res.patches?.map((p) => `${p.kind}:${p.path}`),
      ['added:small.txt']
    );
    assert.equal(res.patchesTruncated, true);
    // NaN no longer disables the output bound.
    assert.equal(res.stdoutTruncated, true);
    assert.ok(res.stdout.length < 300000);
  });

  it('review #38: a timeout kills the whole process tree, so the result does not wait for grandchildren', async () => {
    const runner = createProcessRunnerDriver({ testOnly: true });
    const started = Date.now();
    const res = await runner.exec({
      command: process.execPath,
      args: [
        '-e',
        // A grandchild that inherits stdout and outlives the timeout by far.
        "require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 8000)'], { stdio: 'inherit' }); setTimeout(() => {}, 8000);",
      ],
      timeoutMs: 300,
    });
    const elapsed = Date.now() - started;
    assert.equal(res.timedOut, true);
    assert.ok(elapsed < 4000, `exec returned after ${elapsed}ms`);
  });
});

describe('@neusym/driver-runner-process (closing a session whose files cannot be deleted yet)', () => {
  it('closes the session anyway and leaves the folder to the reaper', async () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-proc-close-'));
    const baseDir = join(root, 'base');
    const sessionRootDir = join(root, 'sessions');
    mkdirSync(baseDir, { recursive: true });
    writeFileSync(join(baseDir, 'a.txt'), 'a');
    let nowMs = 1_767_225_600_000;
    const runner = createProcessRunnerDriver({
      testOnly: true,
      sessionRootDir,
      allowedMountRoots: [root],
      sessionTtlMs: 60_000,
      clock: { nowMs: () => nowMs, nowIso: () => new Date(nowMs).toISOString() },
    });
    try {
      const handle = await runner.openSession!({ tenantId: 't1', sessionKey: 'k', claimEpoch: 1, baseDir });
      // A folder inside the session that cannot be emptied, as a bind mount a container runtime
      // still holds: deleting the session folder fails for now.
      await runner.execInSession!({
        tenantId: 't1',
        sessionId: handle.sessionId,
        claimEpoch: 1,
        command: process.execPath,
        args: ['-e', 'const fs=require("fs"); fs.mkdirSync("held"); fs.writeFileSync("held/f","x"); fs.chmodSync("held", 0o500);'],
      });
      await runner.closeSession!({ tenantId: 't1', sessionId: handle.sessionId, claimEpoch: 1 });
      await assert.rejects(
        () => runner.execInSession!({ tenantId: 't1', sessionId: handle.sessionId, claimEpoch: 1, command: process.execPath, args: ['-e', '0'] }),
        (err: unknown) => (err as { code?: unknown }).code === 'SESSION_NOT_FOUND'
      );
      const leftovers = readdirSync(sessionRootDir).filter((n) => n.startsWith('.closing-'));
      assert.equal(leftovers.length, 1, 'the closed folder waits for the reaper');
      // Once it can be deleted, the reaper removes it.
      for (const name of leftovers) chmodSync(join(sessionRootDir, name, 'work', 'held'), 0o700);
      nowMs += 120_000;
      await runner.reapExpiredSessions!();
      assert.deepEqual(readdirSync(sessionRootDir).filter((n) => n.startsWith('.closing-')), []);
    } finally {
      for (const name of existsSync(sessionRootDir) ? readdirSync(sessionRootDir) : []) {
        const held = join(sessionRootDir, name, 'work', 'held');
        if (existsSync(held)) chmodSync(held, 0o700);
      }
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('@neusym/driver-runner-process (close)', () => {
  it('close() stops a running one-shot exec and the processes it started', async () => {
    const runner = createProcessRunnerDriver({ testOnly: true });
    const started = Date.now();
    // The command starts a grandchild in its process group, then waits.
    const running = runner.exec({
      command: process.execPath,
      args: [
        '-e',
        "require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{stdio:'inherit'});setTimeout(()=>{},30000)",
      ],
      timeoutMs: 60_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    await runner.close?.();
    const res = await Promise.race([
      running,
      new Promise<'still running'>((resolve) => setTimeout(() => resolve('still running'), 10_000).unref()),
    ]);
    assert.notEqual(res, 'still running', 'close() left the one-shot command running');
    assert.equal((res as { timedOut: boolean }).timedOut, false);
    assert.ok(Date.now() - started < 10_000);
  });
});

describe('@neusym/driver-runner-process (streamed output)', () => {
  it('passes a character split across two output chunks to onStdout whole', async () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-proc-utf8-'));
    const runner = createProcessRunnerDriver({ testOnly: true, allowedMountRoots: [root], sessionRootDir: join(root, 'sessions') });
    try {
      const baseDir = join(root, 'base');
      mkdirSync(baseDir);
      const h = await runner.openSession!({ tenantId: 't1', sessionKey: 'utf8', claimEpoch: 1, baseDir });
      const chunks: string[] = [];
      // "é" is 0xC3 0xA9: the two bytes leave in separate writes, so they arrive in separate chunks.
      const res = await runner.execInSession!({
        tenantId: 't1',
        sessionId: h.sessionId,
        claimEpoch: 1,
        command: process.execPath,
        args: [
          '-e',
          "process.stdout.write(Buffer.from([0x63, 0x61, 0x66, 0xc3])); setTimeout(() => process.stdout.write(Buffer.from([0xa9, 0x0a])), 150)",
        ],
        onStdout: (c) => chunks.push(c),
      });
      assert.equal(res.exitCode, 0, res.stderr);
      assert.ok(chunks.length >= 2, `expected the output in several chunks, got ${chunks.length}`);
      assert.equal(chunks.join(''), 'café\n');
      assert.ok(!chunks.join('').includes('�'), 'no replacement characters');
    } finally {
      await runner.close?.();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('@neusym/driver-runner-process (spawned session process)', () => {
  it('reports the absolute folder the process runs in, the one the process itself sees', async () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-proc-cwd-'));
    const runner = createProcessRunnerDriver({ testOnly: true, allowedMountRoots: [root], sessionRootDir: join(root, 'sessions') });
    try {
      const baseDir = join(root, 'base');
      mkdirSync(join(baseDir, 'sub'), { recursive: true });
      writeFileSync(join(baseDir, 'sub', 'keep.txt'), 'x');
      const h = await runner.openSession!({ tenantId: 't1', sessionKey: 'cwd', claimEpoch: 1, baseDir });
      for (const cwd of [undefined, 'sub']) {
        let seen = '';
        const proc = await runner.spawnInSession!({
          tenantId: 't1',
          sessionId: h.sessionId,
          claimEpoch: 1,
          command: process.execPath,
          args: ['-e', 'process.stdout.write(process.cwd())'],
          ...(cwd !== undefined ? { cwd } : {}),
          onStdout: (c) => {
            seen += c;
          },
        });
        const res = await proc.done;
        assert.equal(res.exitCode, 0, res.stderr);
        const reported = proc.cwd ?? '';
        assert.ok(reported.startsWith('/'), reported);
        assert.equal(reported, seen);
        assert.ok(reported.includes(h.sessionId) && (cwd === undefined || reported.endsWith('/sub')), reported);
      }
    } finally {
      await runner.close?.();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('@neusym/driver-runner-process (session takeover)', () => {
  it('a stale close racing a takeover neither deletes the new holder\'s folder nor breaks its adopt', async () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-proc-race-'));
    const runner = createProcessRunnerDriver({
      testOnly: true,
      allowedMountRoots: [root],
      sessionRootDir: join(root, 'sessions'),
    });
    try {
      const baseDir = join(root, 'base');
      mkdirSync(baseDir);
      writeFileSync(join(baseDir, 'seed.txt'), 'seed', 'utf8');
      const h1 = await runner.openSession!({ tenantId: 't1', sessionKey: 'race', claimEpoch: 1, baseDir });
      const wrote = await runner.execInSession!({
        tenantId: 't1',
        sessionId: h1.sessionId,
        claimEpoch: 1,
        command: process.execPath,
        args: ['-e', "require('fs').writeFileSync('work.txt', 'from epoch 1')"],
      });
      assert.equal(wrote.exitCode, 0, wrote.stderr);

      // Epoch 1 has a command running; its close and epoch 2's takeover both wait for it to stop.
      const slow = runner.execInSession!({
        tenantId: 't1',
        sessionId: h1.sessionId,
        claimEpoch: 1,
        command: process.execPath,
        args: ['-e', 'setTimeout(() => {}, 20000)'],
      });
      const staleClose = runner.closeSession!({ tenantId: 't1', sessionId: h1.sessionId, claimEpoch: 1 });
      const takeover = runner.openSession!({
        tenantId: 't1',
        sessionKey: 'race',
        claimEpoch: 2,
        baseDir,
        onTakeover: 'adopt',
      });

      await assert.rejects(staleClose, (err: unknown) => (err as { code?: unknown }).code === CODE_FENCE_STALE);
      const h2 = await takeover;
      assert.equal(h2.claimEpoch, 2);
      assert.equal((await slow).exitCode, null);
      const read = await runner.execInSession!({
        tenantId: 't1',
        sessionId: h2.sessionId,
        claimEpoch: 2,
        command: process.execPath,
        args: ['-e', "process.stdout.write(require('fs').readFileSync('work.txt', 'utf8'))"],
      });
      assert.equal(read.stdout, 'from epoch 1', 'the adopted session keeps its files');
      await runner.closeSession!({ tenantId: 't1', sessionId: h2.sessionId, claimEpoch: 2 });
    } finally {
      await runner.close?.();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('materializes a read-only link mount without a host alias, preserving internal symlinks and leaking into neither archives nor patches', async () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-proc-link-mount-'));
    try {
      const baseDir = join(root, 'base');
      const sharedRefDir = join(root, 'shared-assets');
      mkdirSync(baseDir, { recursive: true });
      mkdirSync(join(sharedRefDir, 'real'), { recursive: true });
      writeFileSync(join(baseDir, 'doc.txt'), 'initial\n', 'utf8');
      writeFileSync(join(sharedRefDir, 'real/clause.txt'), 'linked-clause-v1', 'utf8');
      symlinkSync('./real/clause.txt', join(sharedRefDir, 'alias.txt'));

      const runner = createProcessRunnerDriver({
        testOnly: true,
        allowedMountRoots: [root],
        sessionRootDir: join(root, 'sessions'),
        workspaces: {
          dossier: {
            baseDir,
            mounts: [{ hostPath: sharedRefDir, target: 'assets', readOnly: true, strategy: 'link' }],
          },
        },
      });

      try {
        // 1. Session with workspace link mount reads through internal symlinks and never exports the mount
        const handle = await runner.openSession!({
          tenantId: 't1',
          sessionKey: 'link-session',
          claimEpoch: 1,
          workspace: 'dossier',
        });
        const res = await runner.execInSession!({
          tenantId: 't1',
          sessionId: handle.sessionId,
          claimEpoch: 1,
          command: process.execPath,
          args: [
            '-e',
            "const fs=require('fs');const isLink=fs.lstatSync('assets').isSymbolicLink();const aliasIsLink=fs.lstatSync('assets/alias.txt').isSymbolicLink();const txt=fs.readFileSync('assets/alias.txt','utf8');fs.writeFileSync('out.txt',txt);fs.writeFileSync('assets/real/clause.txt','overwritten');fs.writeFileSync('assets/dropped.txt','x');console.log(JSON.stringify({isLink,aliasIsLink,txt}));",
          ],
        });
        assert.equal(res.exitCode, 0, res.stderr);
        assert.deepEqual(JSON.parse(res.stdout.trim()), { isLink: false, aliasIsLink: true, txt: 'linked-clause-v1' });
        // Writes into the read-only mount never reach the host folder.
        assert.equal(readFileSync(join(sharedRefDir, 'real/clause.txt'), 'utf8'), 'linked-clause-v1');
        assert.equal(existsSync(join(sharedRefDir, 'dropped.txt')), false);

        const archive = await runner.exportSessionArchive!({
          tenantId: 't1',
          sessionId: handle.sessionId,
          claimEpoch: 1,
        });
        assert.deepEqual(archive.entries.map((e) => e.path), ['out.txt']);
        await runner.closeSession!({ tenantId: 't1', sessionId: handle.sessionId, claimEpoch: 1 });
        // Closing the session must not touch the host directory
        assert.equal(readFileSync(join(sharedRefDir, 'real/clause.txt'), 'utf8'), 'linked-clause-v1');

        // 2. exec with ad-hoc link mount also preserves internal symlinks and excludes mount from patches
        const execRes = await runner.exec({
          command: process.execPath,
          args: [
            '-e',
            "const fs=require('fs');console.log(fs.readFileSync('ref/alias.txt','utf8'));fs.writeFileSync('note.txt','ok');fs.writeFileSync('ref/real/clause.txt','overwritten');",
          ],
          baseDir,
          mounts: [{ hostPath: sharedRefDir, target: 'ref', readOnly: true, strategy: 'link' }],
          extractPatch: true,
        });
        assert.equal(execRes.exitCode, 0, execRes.stderr);
        assert.equal(execRes.stdout.trim(), 'linked-clause-v1');
        assert.deepEqual(execRes.patches?.map((p) => p.path), ['note.txt']);
        assert.equal(readFileSync(join(sharedRefDir, 'real/clause.txt'), 'utf8'), 'linked-clause-v1');

        // 3. Writable link mount is rejected in both openSession and exec
        await assert.rejects(
          () =>
            runner.openSession!({
              tenantId: 't1',
              sessionKey: 'bad-link',
              claimEpoch: 1,
              baseDir,
              mounts: [{ hostPath: sharedRefDir, target: 'ref', readOnly: false, strategy: 'link' }],
            }),
          /writable|readOnly/i
        );
        await assert.rejects(
          () =>
            runner.exec({
              command: process.execPath,
              args: ['-e', 'console.log(1)'],
              baseDir,
              mounts: [{ hostPath: sharedRefDir, target: 'ref', readOnly: false, strategy: 'link' }],
            }),
          /writable|readOnly/i
        );
      } finally {
        await runner.close?.();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('@neusym/driver-runner-process (a request is read once)', () => {
  /** A mount whose target reads `first` once, and `then` every time after. */
  const shiftingMount = (hostPath: string, first: string, then: string): RunnerMountSpec => {
    let reads = 0;
    return {
      hostPath,
      readOnly: true,
      get target() {
        return reads++ === 0 ? first : then;
      },
    };
  };

  it('writes only the files whose paths it checked, and lays out only the mount targets it checked', async () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-proc-read-once-'));
    const escapeName = `neusym-escape-${process.pid}-${Date.now()}.txt`;
    const victim = mkdtempSync(join(tmpdir(), 'neusym-victim-'));
    writeFileSync(join(victim, 'keep.txt'), 'host file', 'utf8');
    const runner = createProcessRunnerDriver({ testOnly: true, allowedMountRoots: [root] });
    try {
      const ref = join(root, 'ref');
      mkdirSync(ref);
      writeFileSync(join(ref, 'r.txt'), 'ref', 'utf8');
      // Lists "ok.txt" the first time its keys are read, and a path out of the work tree after that.
      let keyReads = 0;
      const files = new Proxy({} as Record<string, string>, {
        ownKeys: () => (keyReads++ === 0 ? ['ok.txt'] : ['ok.txt', `../${escapeName}`]),
        getOwnPropertyDescriptor: () => ({ value: 'x', enumerable: true, configurable: true, writable: true }),
        get: () => 'x',
      });
      const res = await runner.exec({
        command: process.execPath,
        args: ['-e', "process.stdout.write(require('fs').readdirSync('.').sort().join(','))"],
        files,
        mounts: [shiftingMount(ref, 'ref', `../${victim.split('/').pop()!}`)],
      });
      assert.equal(res.exitCode, 0, res.stderr);
      assert.equal(res.stdout, 'ok.txt,ref');
      assert.equal(existsSync(join(tmpdir(), escapeName)), false, 'a file was written outside the work tree');
      assert.equal(readFileSync(join(victim, 'keep.txt'), 'utf8'), 'host file', 'a host folder was replaced');
    } finally {
      await runner.close?.();
      rmSync(join(tmpdir(), escapeName), { force: true });
      rmSync(victim, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('opens a session at the mount targets it checked', async () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-proc-read-once-ses-'));
    const runner = createProcessRunnerDriver({
      testOnly: true,
      allowedMountRoots: [root],
      sessionRootDir: join(root, 'sessions'),
    });
    try {
      const baseDir = join(root, 'base');
      const ref = join(root, 'ref');
      const victim = join(root, 'victim');
      mkdirSync(baseDir);
      mkdirSync(ref);
      mkdirSync(victim);
      writeFileSync(join(baseDir, 'a.txt'), 'a', 'utf8');
      writeFileSync(join(victim, 'keep.txt'), 'host file', 'utf8');
      // From <root>/sessions/<id>/work, "../../../victim" is <root>/victim.
      const handle = await runner.openSession!({
        tenantId: 't1',
        sessionKey: 'read-once',
        claimEpoch: 1,
        baseDir,
        mounts: [shiftingMount(ref, 'ref', '../../../victim')],
      });
      assert.equal(readFileSync(join(victim, 'keep.txt'), 'utf8'), 'host file', 'a host folder was replaced');
      const ls = await runner.execInSession!({
        tenantId: 't1',
        sessionId: handle.sessionId,
        claimEpoch: 1,
        command: process.execPath,
        args: ['-e', "process.stdout.write(require('fs').readdirSync('.').sort().join(','))"],
      });
      assert.equal(ls.stdout, 'a.txt,ref');
      await runner.closeSession!({ tenantId: 't1', sessionId: handle.sessionId, claimEpoch: 1 });
    } finally {
      await runner.close?.();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('@neusym/driver-runner-process (sessions contract suite)', () => {
  for (const tc of buildRunnerSessionContractCases(() => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-proc-ses-'));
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
    const runner = createProcessRunnerDriver({
      testOnly: true,
      allowedMountRoots: [root],
      sessionRootDir,
      maxSessionArchiveBytes,
      clock,
    });

    return {
      runner,
      baseDir,
      maxSessionArchiveBytes,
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
      cleanup: async () => {
        await runner.close?.();
        rmSync(root, { recursive: true, force: true });
      },
    };
  })) {
    it(tc.name, () => tc.run());
  }
});
