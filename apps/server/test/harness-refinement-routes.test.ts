import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { EXECUTOR_PORT, type ExecutorPort } from '@neusym/contract-executor';
import { WORKERS_PORT, type WorkersPort } from '@neusym/contract-workers';
import { createOperatorServer, openServerWorkspace } from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');

async function reqJson(
  baseUrl: string,
  method: 'GET' | 'POST',
  path: string,
  token: string,
  body?: unknown
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe('@neusym/server harness-refinement routes', () => {
  it('enforces RBAC and handles session refinement request, inspect, components, notes, rollback, and purge', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-server-ch-'));
    writeFileSync(
      join(dir, 'workspace.json'),
      JSON.stringify({
        level: 'review',
        profile: 'test',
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

    const booted = await openServerWorkspace(dir, {
      fallbackRoot: repoRoot,
      env: {},
    });
    const opToken = 'tok-op';
    const approverToken = 'tok-approver';
    const clientToken = 'tok-client';
    const handle = createOperatorServer({
      kernel: booted.kernel,
      tokens: {
        [opToken]: { tenantId: 't1', actorId: 'ops-1', roles: ['operator'] },
        [approverToken]: { tenantId: 't1', actorId: 'rev-1', roles: ['approver'] },
        [clientToken]: { tenantId: 't1', actorId: 'user-1', roles: ['client'] },
      },
    });
    const { url } = await handle.listen();

    try {
      const executor = booted.kernel.requirePort<ExecutorPort>(EXECUTOR_PORT);
      const workers = booted.kernel.requirePort<WorkersPort>(WORKERS_PORT);
      const setupCtx = booted.kernel.createContext({ tenantId: 't1', actorId: 'ops-1' });
      const baseDef = await executor.registerAgentDef!(setupCtx, {
        name: 'assistant',
        instructions: 'Answer concisely.',
      });
      await executor.setActiveAgentDef!(setupCtx, { agentDefId: baseDef.id });

      // RBAC: clients cannot read or mutate; approvers can read but cannot mutate.
      assert.equal((await reqJson(url, 'GET', '/refinements', clientToken)).status, 403);
      assert.equal((await reqJson(url, 'GET', '/refinements/components', clientToken)).status, 403);
      assert.equal((await reqJson(url, 'GET', '/refinements/notes', clientToken)).status, 403);
      assert.equal((await reqJson(url, 'POST', '/refinements', clientToken, { scope: 'session' })).status, 403);
      assert.equal((await reqJson(url, 'POST', '/refinements', approverToken, { scope: 'session' })).status, 403);
      assert.equal((await reqJson(url, 'POST', '/refinements/sessions/sess-http/purge', approverToken, {})).status, 403);
      assert.equal((await reqJson(url, 'GET', '/refinements', approverToken)).status, 200);

      // Validation errors and 404 handling
      const badScope = await reqJson(url, 'POST', '/refinements', opToken, { scope: 'invalid' });
      assert.equal(badScope.status, 400);
      assert.equal(badScope.body.error, 'INVALID_REFINEMENT');

      const badLayer = await reqJson(url, 'POST', '/refinements', opToken, {
        scope: 'session',
        targetLayer: 'nonexistent',
      });
      assert.equal(badLayer.status, 400);
      assert.equal(badLayer.body.error, 'INVALID_REFINEMENT');

      const notFound = await reqJson(url, 'GET', '/refinements/href_missing', opToken);
      assert.equal(notFound.status, 404);
      assert.equal(notFound.body.error, 'HARNESS_REFINEMENT_NOT_FOUND');

      const rbMissing = await reqJson(url, 'POST', '/refinements/href_missing/rollback', opToken, { reason: 'nope' });
      assert.equal(rbMissing.status, 404);
      assert.equal(rbMissing.body.error, 'HARNESS_REFINEMENT_NOT_FOUND');

      // Queue a session prompt_note refinement via HTTP and drain the deferred job
      const created = await reqJson(url, 'POST', '/refinements', opToken, {
        scope: 'session',
        sessionId: 'sess-http',
        reason: 'Operator schema guidance',
        proposedNote: {
          key: 'schema-check',
          title: 'Validate JSON schema',
          content: 'Verify required fields before submitting any structured payload.',
        },
      });
      assert.equal(created.status, 202);
      const refId = (created.body.refinement as { id: string }).id;
      assert.ok(refId.length > 0);

      const drained = await workers.runPending({ only: 'jobs', refill: true, tenantId: 't1' });
      assert.ok(drained.leased >= 1);
      await booted.kernel.settleEvents();

      // GET /refinements/:id shows applied refinement with noteId
      const got = await reqJson(url, 'GET', `/refinements/${encodeURIComponent(refId)}`, approverToken);
      assert.equal(got.status, 200);
      const applied = got.body.refinement as { id: string; status: string; noteId?: string; sessionId?: string };
      assert.equal(applied.status, 'applied');
      assert.equal(applied.sessionId, 'sess-http');
      assert.ok(applied.noteId);

      // GET /refinements?scope=session&sessionId=sess-http&status=applied
      const listed = await reqJson(url, 'GET', '/refinements?scope=session&sessionId=sess-http&status=applied', opToken);
      assert.equal(listed.status, 200);
      assert.equal((listed.body.refinements as unknown[]).length, 1);

      // GET /refinements/notes?sessionId=sess-http
      const notes = await reqJson(url, 'GET', '/refinements/notes?sessionId=sess-http', opToken);
      assert.equal(notes.status, 200);
      const noteRows = notes.body.notes as { id: string; key: string; active: boolean }[];
      assert.equal(noteRows.length, 1);
      assert.equal(noteRows[0]?.key, 'schema-check');
      assert.equal(noteRows[0]?.active, true);

      // GET /refinements/components?sessionId=sess-http
      const comps = await reqJson(url, 'GET', '/refinements/components?sessionId=sess-http&activeOnly=true', opToken);
      assert.equal(comps.status, 200);
      const compRows = comps.body.components as { layer: string; name: string }[];
      assert.ok(compRows.some((c) => c.layer === 'prompt_note' && c.name === 'schema-check'));
      assert.ok(compRows.some((c) => c.layer === 'agent_def' && c.name === 'assistant'));

      // Approver cannot roll back; operator can roll back
      assert.equal(
        (await reqJson(url, 'POST', `/refinements/${encodeURIComponent(refId)}/rollback`, approverToken, { reason: 'no' })).status,
        403
      );
      const rolled = await reqJson(url, 'POST', `/refinements/${encodeURIComponent(refId)}/rollback`, opToken, {
        reason: 'Superseded by global update',
      });
      assert.equal(rolled.status, 200);
      const reverted = rolled.body.refinement as { status: string; revertReason?: string; revertedBy?: string };
      assert.equal(reverted.status, 'reverted');
      assert.equal(reverted.revertReason, 'Superseded by global update');
      assert.equal(reverted.revertedBy, 'ops-1');

      const notesAfterRb = await reqJson(url, 'GET', '/refinements/notes?sessionId=sess-http&activeOnly=true', opToken);
      assert.equal(notesAfterRb.status, 200);
      assert.equal((notesAfterRb.body.notes as unknown[]).length, 0);

      // Create another session overlay and purge it via POST /refinements/sessions/:id/purge
      const second = await reqJson(url, 'POST', '/refinements', opToken, {
        scope: 'session',
        sessionId: 'sess-http',
        reason: 'Second overlay',
        proposedNote: {
          key: 'timeout-hint',
          title: 'Timeout recovery',
          content: 'Check status before retrying on timeout.',
        },
      });
      assert.equal(second.status, 202);
      await workers.runPending({ only: 'jobs', refill: true, tenantId: 't1' });
      await booted.kernel.settleEvents();
      assert.equal(((await reqJson(url, 'GET', '/refinements/notes?sessionId=sess-http&activeOnly=true', opToken)).body.notes as unknown[]).length, 1);

      const purged = await reqJson(url, 'POST', '/refinements/sessions/sess-http/purge', opToken, {
        reason: 'Session finished',
      });
      assert.equal(purged.status, 200);
      assert.equal(purged.body.sessionId, 'sess-http');
      assert.equal(purged.body.deactivatedNotes, 1);
      assert.equal(((await reqJson(url, 'GET', '/refinements/notes?sessionId=sess-http&activeOnly=true', opToken)).body.notes as unknown[]).length, 0);
    } finally {
      await handle.close();
      await booted.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
