import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { MEMORY_PORT, type MemoryPort } from '@neusym/contract-memory';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { openWorkspace } from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');
// memory-consolidation, the kit whose handler defers a job here, is Enterprise: the open-source tree has none.
const hasMemoryConsolidation = existsSync(join(repoRoot, 'kits/knowledge/memory-consolidation/src'));

describe('@neusym/cli flushEvents (work handlers deferred)', () => {
  it('runs the kit jobs handlers deferred before a command returns, and never a task', { skip: !hasMemoryConsolidation && 'EE memory-consolidation kit not present in OSS checkout' }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-cli-flush-jobs-'));
    const kits = [
      'intake',
      'tasks',
      'harness',
      'tool-gateway',
      'secrets',
      'budget',
      'tenancy',
      'injection-guard',
      'worker-pool',
      'memory',
      'memory-consolidation',
      'retrieval',
      'search-keyword',
    ].map((id) => `@neusym/kit-${id}@0.1.0`);
    writeFileSync(
      join(dir, 'workspace.json'),
      JSON.stringify({
        level: 'review',
        profile: 'test',
        kits,
        grants: { systemStore: ['tenancy'], contextIssuer: ['worker-pool'] },
        kitConfigs: { 'memory-consolidation': { minGroupSize: 2 } },
      })
    );
    const session = await openWorkspace(dir, { fallbackRoot: repoRoot, env: {}, runtimeOverrides: { model: { turns: [] } } });
    try {
      const ctx = session.newContext();
      const memory = session.kernel.requirePort<MemoryPort>(MEMORY_PORT);
      const tasks = session.kernel.requirePort<TasksPort>(TASKS_PORT);
      const task = await tasks.createTask(ctx, { prompt: 'left for neusym work' });
      for (const id of ['note-1', 'note-2']) {
        await memory.admitClaim(ctx, {
          id,
          kind: 'episode',
          content: { topic: 'release', summary: `Release note ${id}.` },
          source: `run:${id}`,
        });
      }

      const report = await session.flushEvents();
      assert.equal(report.failed, 0);
      // memory-consolidation deferred the consolidation out of its handler; the flush ran it.
      const derived = (await memory.queryClaims(ctx, { statuses: ['candidate', 'verified'] })).filter((c) =>
        c.source.startsWith('consolidation:')
      );
      assert.equal(derived.length, 1);
      // Tasks are not the flush's to run.
      assert.equal((await tasks.getTask(ctx, task.id))?.status, 'queued');
    } finally {
      await session.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
