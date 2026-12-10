import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { runCli } from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');

describe('@neusym/cli refine commands', () => {
  it('supports request, history/list, get, components, notes, rollback, and purge end-to-end', async () => {
    const wsDir = mkdtempSync(join(tmpdir(), 'neusym-cli-refine-'));
    try {
      writeFileSync(
        join(wsDir, 'workspace.json'),
        JSON.stringify({
          level: 'review',
          profile: 'local',
          kits: [
            '@neusym/kit-tenancy@0.1.0',
            '@neusym/kit-secrets@0.1.0',
            '@neusym/kit-injection-guard@0.1.0',
            '@neusym/kit-budget@0.1.0',
            '@neusym/kit-tasks@0.1.0',
            '@neusym/kit-intake@0.1.0',
            '@neusym/kit-tool-gateway@0.1.0',
            '@neusym/kit-harness@0.1.0',
            '@neusym/kit-diagnostics@0.1.0',
            '@neusym/kit-scheduler@0.1.0',
            '@neusym/kit-worker-pool@0.1.0',
            '@neusym/kit-skills@0.1.0',
            '@neusym/kit-harness-refinement@0.1.0',
          ],
          grants: { systemStore: ['tenancy'], contextIssuer: ['scheduler', 'worker-pool'] },
        })
      );

      // 1. Request a session refinement with a proposed note; flushEvents() drains the deferred job.
      const reqRes = await runCli(
        [
          'refine',
          'request',
          wsDir,
          '--scope',
          'session',
          '--session',
          'sess-cli',
          '--note-key',
          'schema-check',
          '--note-title',
          'Validate Schema',
          '--note-content',
          'Always verify required fields before submitting.',
          '--reason',
          'CLI session overlay',
          '--as',
          'ops-1',
          '--json',
        ],
        repoRoot
      );
      assert.equal(reqRes.exitCode, 0);
      const created = JSON.parse(reqRes.stdout) as {
        refinement: { id: string; status: string; noteId?: string; sessionId?: string };
      };
      assert.equal(created.refinement.status, 'applied');
      assert.equal(created.refinement.sessionId, 'sess-cli');
      assert.ok(created.refinement.noteId);
      const refId = created.refinement.id;

      // 2. History (JSON) and list alias (text)
      const histRes = await runCli(
        ['refine', 'history', wsDir, '--scope', 'session', '--session', 'sess-cli', '--json'],
        repoRoot
      );
      assert.equal(histRes.exitCode, 0);
      const hist = JSON.parse(histRes.stdout) as { refinements: { id: string; status: string }[] };
      assert.equal(hist.refinements.length, 1);
      assert.equal(hist.refinements[0]?.id, refId);

      const listRes = await runCli(['refine', 'list', wsDir, '--session', 'sess-cli'], repoRoot);
      assert.equal(listRes.exitCode, 0);
      assert.match(listRes.stdout, new RegExp(refId));
      assert.match(listRes.stdout, /applied/);

      // 3. Get single refinement
      const getRes = await runCli(['refine', 'get', wsDir, refId, '--json'], repoRoot);
      assert.equal(getRes.exitCode, 0);
      const fetched = JSON.parse(getRes.stdout) as { refinement: { id: string; noteId?: string } };
      assert.equal(fetched.refinement.id, refId);
      assert.equal(fetched.refinement.noteId, created.refinement.noteId);

      // 4. Components and notes inspection
      const compRes = await runCli(
        ['refine', 'components', wsDir, '--session', 'sess-cli', '--active-only', '--json'],
        repoRoot
      );
      assert.equal(compRes.exitCode, 0);
      const comps = JSON.parse(compRes.stdout) as { components: { layer: string; name: string; active: boolean }[] };
      assert.ok(comps.components.some((c) => c.layer === 'prompt_note' && c.name === 'schema-check' && c.active));

      const notesRes = await runCli(
        ['refine', 'notes', wsDir, '--session', 'sess-cli', '--active-only', '--json'],
        repoRoot
      );
      assert.equal(notesRes.exitCode, 0);
      const notes = JSON.parse(notesRes.stdout) as { notes: { key: string; active: boolean }[] };
      assert.equal(notes.notes.length, 1);
      assert.equal(notes.notes[0]?.key, 'schema-check');

      // 5. Rollback the refinement and confirm the note is deactivated
      const rbRes = await runCli(
        ['refine', 'rollback', wsDir, refId, '--as', 'ops-1', '--reason', 'Revert CLI test', '--json'],
        repoRoot
      );
      assert.equal(rbRes.exitCode, 0);
      const reverted = JSON.parse(rbRes.stdout) as { refinement: { status: string; revertReason?: string } };
      assert.equal(reverted.refinement.status, 'reverted');
      assert.equal(reverted.refinement.revertReason, 'Revert CLI test');

      const notesAfterRb = await runCli(
        ['refine', 'notes', wsDir, '--session', 'sess-cli', '--active-only', '--json'],
        repoRoot
      );
      assert.equal((JSON.parse(notesAfterRb.stdout) as { notes: unknown[] }).notes.length, 0);

      // 6. Add another session overlay and purge all overlays for sess-cli
      const req2 = await runCli(
        [
          'refine',
          'request',
          wsDir,
          '--scope',
          'session',
          '--session',
          'sess-cli',
          '--note-key',
          'retry-order',
          '--note-title',
          'Retry Order',
          '--note-content',
          'Inspect error code before retrying.',
          '--as',
          'ops-1',
          '--json',
        ],
        repoRoot
      );
      assert.equal(req2.exitCode, 0);
      assert.equal((JSON.parse(req2.stdout) as { refinement: { status: string } }).refinement.status, 'applied');

      const purgeRes = await runCli(
        ['refine', 'purge', wsDir, 'sess-cli', '--as', 'ops-1', '--reason', 'Clean session', '--json'],
        repoRoot
      );
      assert.equal(purgeRes.exitCode, 0);
      const purged = JSON.parse(purgeRes.stdout) as { sessionId: string; deactivatedNotes: number };
      assert.equal(purged.sessionId, 'sess-cli');
      assert.equal(purged.deactivatedNotes, 1);

      const notesAfterPurge = await runCli(
        ['refine', 'notes', wsDir, '--session', 'sess-cli', '--active-only', '--json'],
        repoRoot
      );
      assert.equal((JSON.parse(notesAfterPurge.stdout) as { notes: unknown[] }).notes.length, 0);
    } finally {
      rmSync(wsDir, { recursive: true, force: true });
    }
  });
});
