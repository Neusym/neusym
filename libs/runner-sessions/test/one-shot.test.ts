import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { CODE_UNKNOWN_RUNNER_WORKSPACE, DEFAULT_EXCLUDE_DIRS, DEFAULT_PATCH_IGNORE_DIRS } from '@neusym/contract-runner';
import { captureOutput, notStartedProcess } from '../src/commands.js';
import {
  commandMaxOutputBytes,
  commandTimeoutMs,
  planOneShotRun,
  prepareOneShotWorkDir,
  type OneShotRules,
  type OneShotSettings,
} from '../src/one-shot.js';

const codeOf = (err: unknown): unknown => (err as { code?: unknown } | null)?.code;

function settingsFor(root: string, extra: Partial<OneShotSettings> = {}): OneShotSettings {
  return {
    workspaces: {},
    allowedMountRoots: [root],
    maxTimeoutMs: 60_000,
    defaultExcludeDirs: DEFAULT_EXCLUDE_DIRS,
    defaultPatchIgnoreDirs: DEFAULT_PATCH_IGNORE_DIRS,
    extraSecretFilePatterns: [],
    maxPatchFileBytes: 1 << 20,
    maxPatchTotalBytes: 1 << 22,
    ...extra,
  };
}

const anyMount: OneShotRules = { name: 'Test runner', checkMount: () => {} };

/** Work trees this process made under the temp folder with `prefix`. */
const workDirsWith = (prefix: string): readonly string[] => readdirSync(tmpdir()).filter((n) => n.startsWith(prefix));

describe('one-shot runs: plan, work tree and patches', () => {
  it('applies runner@1 limits, falling back on a non-finite one', () => {
    assert.equal(commandTimeoutMs(undefined, 60_000), 10_000);
    assert.equal(commandTimeoutMs(Number.NaN, 60_000), 10_000);
    assert.equal(commandTimeoutMs(Number.POSITIVE_INFINITY, 60_000), 10_000);
    assert.equal(commandTimeoutMs(500_000, 60_000), 60_000);
    assert.equal(commandTimeoutMs(0, 60_000), 1);
    assert.equal(commandMaxOutputBytes(undefined), 262_144);
    assert.equal(commandMaxOutputBytes(-5), 0);
  });

  it('refuses a bad request before it touches the disk, with the driver\'s own mount rules', () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-oneshot-plan-'));
    try {
      const ref = join(root, 'ref');
      mkdirSync(ref);
      const settings = settingsFor(root, { workspaces: { repo: { baseDir: root } } });
      assert.throws(() => planOneShotRun({ command: ' ' }, settings, anyMount), /Test runner exec command must be a non-empty string/);
      assert.throws(() => planOneShotRun({ command: 'x', workspace: 'repo', baseDir: root }, settings, anyMount), /both "workspace" and "baseDir"/);
      assert.throws(() => planOneShotRun({ command: 'x', files: { '../up.txt': '' } }, settings, anyMount));
      assert.throws(
        () => planOneShotRun({ command: 'x', workspace: 'nope' }, settings, anyMount),
        (err: unknown) => codeOf(err) === CODE_UNKNOWN_RUNNER_WORKSPACE
      );
      assert.throws(() => planOneShotRun({ command: 'x', baseDir: tmpdir() }, settings, anyMount), /outside allowedMountRoots/);
      assert.throws(
        () => planOneShotRun({ command: 'x', mounts: [{ hostPath: ref, target: 'r', strategy: 'zero' as never }] }, settings, anyMount),
        /Invalid sandbox mount strategy/
      );
      const noWrites: OneShotRules = {
        name: 'Test runner',
        checkMount: (_m, readOnly) => {
          if (!readOnly) throw new Error('no writable mounts here');
        },
      };
      assert.throws(
        () => planOneShotRun({ command: 'x', mounts: [{ hostPath: ref, target: 'r', readOnly: false }] }, settings, noWrites),
        /no writable mounts here/
      );
      assert.throws(
        () => planOneShotRun({ command: 'x', mounts: [{ hostPath: ref, target: '/workspace/r' }] }, settings, anyMount),
        /Unsafe sandbox mount target/
      );
      assert.throws(
        () =>
          planOneShotRun(
            { command: 'x', mounts: [{ hostPath: ref, target: 'r' }, { hostPath: root, target: 'r' }] },
            settings,
            anyMount
          ),
        /Duplicate sandbox mount target "r"/
      );

      const plan = planOneShotRun(
        { command: 'x', baseDir: root, timeoutMs: 5, mounts: [{ hostPath: ref, target: 'r', strategy: 'link' }] },
        settings,
        anyMount
      );
      assert.equal(plan.timeoutMs, 5);
      assert.deepEqual([...plan.relativeMountTargets], ['r']);
      assert.deepEqual(plan.mounts, [{ hostPath: plan.mounts[0]!.hostPath, target: 'r', readOnly: true, strategy: 'link' }]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('builds the work tree, lays out mounts per driver, diffs patches, and never trusts a timed-out tree', () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-oneshot-tree-'));
    try {
      const baseDir = join(root, 'base');
      const ref = join(root, 'ref');
      mkdirSync(join(baseDir, 'node_modules'), { recursive: true });
      mkdirSync(join(ref, 'real'), { recursive: true });
      writeFileSync(join(baseDir, 'keep.txt'), 'keep', 'utf8');
      writeFileSync(join(baseDir, 'gone.txt'), 'gone', 'utf8');
      writeFileSync(join(baseDir, '.env'), 'SECRET=1', 'utf8');
      writeFileSync(join(baseDir, 'node_modules', 'dep.js'), 'dep', 'utf8');
      writeFileSync(join(ref, 'real', 'clause.txt'), 'clause', 'utf8');
      symlinkSync('./real/clause.txt', join(ref, 'alias.txt'));
      const settings = settingsFor(root);
      const request = {
        command: 'x',
        baseDir,
        files: { 'added.txt': 'new' },
        mounts: [
          { hostPath: ref, target: 'linked', strategy: 'link' as const },
          { hostPath: ref, target: 'copied' },
        ],
        extractPatch: true,
      };
      const plan = planOneShotRun(request, settings, anyMount);

      const copies = prepareOneShotWorkDir(request, plan, settings, { prefix: 'neusym-oneshot-test-', relativeMounts: 'private-copies' });
      try {
        const w = copies.workDir;
        assert.equal(readFileSync(join(w, 'keep.txt'), 'utf8'), 'keep');
        assert.equal(existsSync(join(w, '.env')), false, 'secret files stay out');
        assert.equal(existsSync(join(w, 'node_modules')), false, 'default excludes stay out');
        assert.equal(lstatSync(join(w, 'linked')).isSymbolicLink(), false);
        assert.equal(lstatSync(join(w, 'linked', 'alias.txt')).isSymbolicLink(), true, '"link" keeps in-mount links');
        assert.equal(existsSync(join(w, 'copied', 'alias.txt')), false, '"copy" leaves links out');
        assert.equal(readFileSync(join(w, 'copied', 'real', 'clause.txt'), 'utf8'), 'clause');

        writeFileSync(join(w, 'keep.txt'), 'changed', 'utf8');
        rmSync(join(w, 'gone.txt'));
        writeFileSync(join(w, 'linked', 'real', 'clause.txt'), 'not a patch', 'utf8');
        const done = copies.finish({ exitCode: 0, stdout: 'o', stderr: '', stdoutTruncated: false, stderrTruncated: false, timedOut: false });
        assert.equal(done.stdout, 'o');
        assert.ok(done.durationMs >= 0);
        assert.deepEqual(
          done.patches?.map((p) => [p.path, p.kind]),
          [
            ['added.txt', 'added'],
            ['gone.txt', 'deleted'],
            ['keep.txt', 'modified'],
          ]
        );
        const timedOut = copies.finish({ exitCode: null, stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false, timedOut: true });
        assert.equal(timedOut.patches, undefined);
      } finally {
        copies.dispose();
      }
      assert.equal(existsSync(copies.workDir), false);

      const points = prepareOneShotWorkDir(request, plan, settings, { prefix: 'neusym-oneshot-test-', relativeMounts: 'mount-points' });
      try {
        assert.deepEqual(readdirSync(join(points.workDir, 'linked')), []);
        assert.deepEqual(readdirSync(join(points.workDir, 'copied')), []);
      } finally {
        points.dispose();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('removes its work tree when a step fails', () => {
    const root = mkdtempSync(join(tmpdir(), 'neusym-oneshot-fail-'));
    try {
      const settings = settingsFor(root);
      const request = { command: 'x', baseDir: root, cwd: 'missing' };
      const plan = planOneShotRun(request, settings, anyMount);
      const before = workDirsWith('neusym-oneshot-fail-run-');
      assert.throws(
        () => prepareOneShotWorkDir(request, plan, settings, { prefix: 'neusym-oneshot-fail-run-', relativeMounts: 'mount-points' }),
        /Sandbox cwd "missing" does not exist/
      );
      assert.deepEqual(workDirsWith('neusym-oneshot-fail-run-'), before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('commands: output capture', () => {
  it('keeps each stream up to the limit and passes on characters split across chunks whole', () => {
    const seen: string[] = [];
    const out = captureOutput(4, {
      onStdout: (text) => seen.push(text),
      onStderr: () => {
        throw new Error('an observer that throws never breaks the capture');
      },
    });
    const euro = Buffer.from('€', 'utf8'); // three bytes
    out.stdout(euro.subarray(0, 2));
    out.stdout(Buffer.concat([euro.subarray(2), Buffer.from('ab', 'utf8')]));
    out.stderr(Buffer.from('xy', 'utf8'));
    out.flush();
    assert.deepEqual(seen, ['€ab']);
    assert.deepEqual(out.result(), {
      stdout: Buffer.concat([euro, Buffer.from('a')]).toString('utf8'),
      stderr: 'xy',
      stdoutTruncated: true,
      stderrTruncated: false,
    });
  });

  it('answers for a process stopped before it started', async () => {
    const proc = notStartedProcess();
    assert.equal(proc.writeStdin('x'), false);
    assert.deepEqual(await proc.done, {
      exitCode: null,
      stdout: '',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      timedOut: false,
      durationMs: 0,
    });
  });
});
