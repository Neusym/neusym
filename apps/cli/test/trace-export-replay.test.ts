import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { TRAJECTORY_FORMAT, type RunTrajectoryRecord } from '@neusym/contract-executor';
import { runCli } from '../src/index.js';
import type { TrajectoryReplayReport } from '../src/commands/replay.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

function writeDurableTestWorkspace(dir: string): void {
  writeFileSync(
    join(dir, 'workspace.json'),
    JSON.stringify(
      {
        level: 'review',
        profile: 'test',
        observe: { capture: 'content' },
        kits: [
          '@neusym/kit-intake@0.1.0',
          '@neusym/kit-tasks@0.1.0',
          '@neusym/kit-harness@0.1.0',
          '@neusym/kit-tool-gateway@0.1.0',
          '@neusym/kit-secrets@0.1.0',
          '@neusym/kit-budget@0.1.0',
          '@neusym/kit-tenancy@0.1.0',
          '@neusym/kit-injection-guard@0.1.0',
          '@neusym/kit-observability@0.1.0',
          '@neusym/kit-diagnostics@0.1.0',
        ],
        grants: { systemStore: ['tenancy'] },
        bindingOverrides: {
          store: { driver: '@neusym/driver-store-sqlite', config: { path: '.neusym/state.db' } },
          blobs: { driver: '@neusym/driver-blobs-fs', config: { rootDir: '.neusym/blobs' } },
          telemetry: { driver: '@neusym/driver-telemetry-jsonl', config: { file: '.neusym/traces.jsonl' } },
        },
        domain: {
          seeds: {
            agentDefs: [
              { name: 'assistant', instructions: 'Be helpful and concise.', activate: true },
              { name: 'alt-assistant', instructions: 'Always verify facts carefully.', activate: false },
            ],
          },
        },
      },
      null,
      2
    )
  );
}

describe('neusym trace --export and neusym replay', () => {
  it('exports a redacted neusym-trajectory/1 file and replays it 1:1 in shadow mode with diff summary', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-replay-cli-'));
    try {
      writeDurableTestWorkspace(dir);

      const turnsPath = join(dir, 'turns.json');
      writeFileSync(
        turnsPath,
        JSON.stringify([{ text: 'Order #42 is ready for pickup.' }]),
        'utf8'
      );

      // 1. Run a live task persisted to SQLite
      const runRes = await runCli(
        ['run', dir, 'Check status of order #42', '--model-turns', turnsPath, '--json'],
        REPO_ROOT
      );
      assert.equal(runRes.exitCode, 0, runRes.stdout);
      const runJson = JSON.parse(runRes.stdout) as { task: { id: string; status: string }; run?: { id: string }; summary?: { runId: string } };
      assert.equal(runJson.task.status, 'completed');
      const runId = runJson.summary?.runId ?? runJson.run?.id;
      assert.ok(runId, `Expected runId in output: ${runRes.stdout}`);

      // 2. Export trajectory via `neusym trace <dir> <runId> --export <file>`
      const trajPath = join(dir, 'exported', 'incident.trajectory.json');
      const exportRes = await runCli(['trace', dir, runId, '--export', trajPath, '--json'], REPO_ROOT);
      assert.equal(exportRes.exitCode, 0, exportRes.stdout);
      const exportInfo = JSON.parse(exportRes.stdout) as { exported: boolean; format: string; runId: string };
      assert.equal(exportInfo.exported, true);
      assert.equal(exportInfo.format, TRAJECTORY_FORMAT);
      assert.ok(existsSync(trajPath), 'exported trajectory file must exist');

      const exported = JSON.parse(readFileSync(trajPath, 'utf8')) as RunTrajectoryRecord;
      assert.equal(exported.format, TRAJECTORY_FORMAT);
      assert.equal(exported.runId, runId);
      assert.equal(exported.status, 'completed');

      // 3. Replay 1:1 offline in shadow mode via `--recorded-turns`
      const replayRes = await runCli(['replay', dir, trajPath, '--recorded-turns', '--json'], REPO_ROOT);
      assert.equal(replayRes.exitCode, 0, replayRes.stdout);
      const report = JSON.parse(replayRes.stdout) as TrajectoryReplayReport;
      assert.equal(report.format, TRAJECTORY_FORMAT);
      assert.equal(report.usedRecordedTurns, true);
      assert.equal(report.replayed.mode, 'shadow');
      assert.equal(report.original.runId, runId);
      assert.equal(report.diff.statusMatched, true);
      assert.equal(report.diff.haltCodeMatched, true);
      assert.equal(report.diff.taintedMatched, true);
      assert.equal(report.diff.toolSequenceMatched, true);
      assert.equal(report.diff.outputMatched, true);

      // 4. Replay with a different --agent-def and verify harness ref diff is surfaced
      const altReplay = await runCli(
        ['replay', dir, trajPath, '--recorded-turns', '--agent-def', 'alt-assistant@v1', '--json'],
        REPO_ROOT
      );
      assert.equal(altReplay.exitCode, 0, altReplay.stdout);
      const altReport = JSON.parse(altReplay.stdout) as TrajectoryReplayReport;
      assert.ok(
        altReport.diff.addedHarnessRefs.some((r) => r.includes('alt-assistant@v1')),
        `Expected alt-assistant@v1 in addedHarnessRefs: ${JSON.stringify(altReport.diff)}`
      );

      // 5. Reject malformed trajectory JSON cleanly
      const badPath = join(dir, 'bad.json');
      writeFileSync(badPath, JSON.stringify({ format: 'unknown/0' }));
      await assert.rejects(() => runCli(['replay', dir, badPath], REPO_ROOT), /Invalid trajectory file/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
