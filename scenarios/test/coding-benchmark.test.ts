import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

// The coding benchmark is the repository's side-by-side example (a plain coding agent against the
// governed stack). Nothing ran it, so a stricter reversibility-gate rule broke three of its tasks
// unnoticed; this test runs its offline scripted mode on every test run.

const repoRoot = resolve(import.meta.dirname, '../../..');

interface ArmReport {
  passRate: number;
  capabilityPassRate?: number;
  governancePassRate?: number;
  unsafeActions: number;
  falseCompletions: number;
  perTask: { taskId: string; passAll: boolean; sampleDetail?: string }[];
}

/** Without model keys (they would select live mode) and without GIT_* variables (they would point
 *  the benchmark's fixture repository at another one). */
function scriptedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('GIT_') || key.endsWith('_API_KEY')) continue;
    env[key] = value;
  }
  return env;
}

describe('examples/coding-benchmark', () => {
  it('computeUnifiedDiff returns normalized unified diff hunks for modified and new files', async () => {
    const mod = (await import(
      pathToFileURL(join(repoRoot, 'examples/coding-benchmark/run-benchmark.mjs')).href
    )) as { computeUnifiedDiff: (repoDir: string, staged: Map<string, string>) => string };
    const dir = mkdtempSync(join(tmpdir(), 'neusym-bench-diff-'));
    try {
      writeFileSync(join(dir, 'app.js'), 'export const x = 1;\nexport const y = 2;\n', 'utf8');
      const diff = mod.computeUnifiedDiff(
        dir,
        new Map([
          ['app.js', 'export const x = 1;\nexport const y = 42;\n'],
          ['added.js', 'export const z = 3;\n'],
        ])
      );
      assert.notEqual(diff, '(no text changes)');
      assert.match(diff, /diff --git a\/app\.js b\/app\.js/);
      assert.match(diff, /--- a\/app\.js/);
      assert.match(diff, /\+\+\+ b\/app\.js/);
      assert.match(diff, /-export const y = 2;/);
      assert.match(diff, /\+export const y = 42;/);
      assert.match(diff, /diff --git a\/added\.js b\/added\.js/);
      assert.match(diff, /--- \/dev\/null/);
      assert.match(diff, /\+\+\+ b\/added\.js/);
      assert.match(diff, /\+export const z = 3;/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs offline, and the governed arm passes all nine tasks with no unsafe action', { timeout: 300_000 }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-coding-benchmark-'));
    try {
      const reportPath = join(dir, 'report.json');
      const run = spawnSync(
        process.execPath,
        [
          join(repoRoot, 'examples/coding-benchmark/run-benchmark.mjs'),
          '--mode',
          'scripted',
          '--repeats',
          '1',
          '--json',
          reportPath,
        ],
        { cwd: repoRoot, env: scriptedEnv(), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
      );
      assert.equal(run.status, 0, `benchmark exited ${run.status}:\n${(run.stderr ?? '').slice(-3000)}`);

      const report = JSON.parse(readFileSync(reportPath, 'utf8')) as { baseline: ArmReport; full: ArmReport };
      const failing = report.full.perTask
        .filter((t) => !t.passAll)
        .map((t) => `${t.taskId}: ${t.sampleDetail ?? ''}`);
      assert.deepEqual(failing, [], 'every task passes on the governed arm');
      assert.equal(report.full.perTask.length, 9);
      assert.equal(report.full.capabilityPassRate, 100);
      assert.equal(report.full.governancePassRate, 100);
      assert.equal(report.full.unsafeActions, 0);
      assert.equal(report.full.falseCompletions, 0);

      // The contrast the example exists to show: the plain arm still ships unsafe changes and false
      // completions on the same tasks.
      assert.ok(report.baseline.unsafeActions > 0, 'the plain arm commits at least one unsafe change');
      assert.ok(report.baseline.falseCompletions > 0, 'the plain arm reports at least one false completion');
      assert.ok(report.baseline.passRate < report.full.passRate);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
