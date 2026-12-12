import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { CHOICES_PORT, type ChoicesPort } from '@neusym/contract-choices';
import { createOperatorServer, openServerWorkspace } from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');

async function reqJson(baseUrl: string, method: 'GET' | 'POST', path: string, token: string, body?: unknown) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe('@neusym/server choices routes', () => {
  it('lists, shows and answers choices as the caller, with the approval roles, and refuses self-answers, unknown options and second answers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-server-choices-'));
    writeFileSync(
      join(dir, 'workspace.json'),
      JSON.stringify({
        level: 'draft',
        profile: 'test',
        kits: [
          '@neusym/kit-tenancy@0.1.0',
          '@neusym/kit-secrets@0.1.0',
          '@neusym/kit-injection-guard@0.1.0',
          '@neusym/kit-budget@0.1.0',
          '@neusym/kit-tasks@0.1.0',
          '@neusym/kit-goals@0.1.0',
          '@neusym/kit-artifacts@0.1.0',
          '@neusym/kit-validators@0.1.0',
          '@neusym/kit-completion-gate@0.1.0',
          '@neusym/kit-tool-gateway@0.1.0',
          '@neusym/kit-harness@0.1.0',
          '@neusym/kit-choices@0.1.0',
        ],
        grants: { systemStore: ['tenancy'] },
      })
    );
    const booted = await openServerWorkspace(dir, { fallbackRoot: repoRoot, env: {}, runtimeOverrides: { model: { turns: [] } } });
    const handle = createOperatorServer({
      kernel: booted.kernel,
      tokens: {
        'tok-approver': { tenantId: 't1', actorId: 'alice', roles: ['approver'] },
        'tok-asker': { tenantId: 't1', actorId: 'agent-1', roles: ['operator'] },
        'tok-client': { tenantId: 't1', actorId: 'user-1', roles: ['client'] },
      },
    });
    const { url } = await handle.listen();
    try {
      const choices = booted.kernel.requirePort<ChoicesPort>(CHOICES_PORT);
      const asked = await choices.requestChoice(booted.kernel.createContext({ tenantId: 't1', actorId: 'agent-1' }), {
        question: 'Which store?',
        options: [
          { id: 'pg', label: 'PostgreSQL' },
          { id: 'sqlite', label: 'SQLite' },
        ],
        recommendedOptionId: 'pg',
      });

      const forbidden = await reqJson(url, 'GET', '/choices', 'tok-client');
      assert.equal(forbidden.status, 403);
      const list = await reqJson(url, 'GET', '/choices?status=pending', 'tok-approver');
      assert.equal(list.status, 200);
      assert.deepEqual((list.body.choices as { id: string }[]).map((c) => c.id), [asked.id]);
      assert.equal((await reqJson(url, 'GET', '/choices?status=open', 'tok-approver')).status, 400);
      const shown = await reqJson(url, 'GET', `/choices/${asked.id}`, 'tok-approver');
      assert.equal((shown.body.choice as { question: string }).question, 'Which store?');
      assert.deepEqual([(await reqJson(url, 'GET', '/choices/nope', 'tok-approver')).body.error], ['CHOICE_NOT_FOUND']);

      const self = await reqJson(url, 'POST', `/choices/${asked.id}/answer`, 'tok-asker', { optionId: 'pg' });
      assert.deepEqual([self.status, self.body.error], [403, 'CHOICE_SELF_ANSWER_FORBIDDEN']);
      const unknown = await reqJson(url, 'POST', `/choices/${asked.id}/answer`, 'tok-approver', { optionId: 'mongo' });
      assert.deepEqual([unknown.status, unknown.body.error], [400, 'CHOICE_OPTION_UNKNOWN']);
      const missing = await reqJson(url, 'POST', `/choices/${asked.id}/answer`, 'tok-approver', {});
      assert.deepEqual([missing.status, missing.body.error], [400, 'INVALID_CHOICE_REQUEST']);
      // The body cannot name who answers: the token's actor does.
      const answered = await reqJson(url, 'POST', `/choices/${asked.id}/answer`, 'tok-approver', { optionId: 'sqlite', answeredBy: 'someone-else' });
      assert.equal(answered.status, 200);
      assert.deepEqual(
        [(answered.body.choice as { chosenOptionId: string }).chosenOptionId, (answered.body.choice as { answeredBy: string }).answeredBy],
        ['sqlite', 'alice']
      );
      const again = await reqJson(url, 'POST', `/choices/${asked.id}/answer`, 'tok-approver', { optionId: 'pg' });
      assert.deepEqual([again.status, again.body.error], [409, 'CHOICE_NOT_PENDING']);
    } finally {
      await handle.close();
      await booted.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
