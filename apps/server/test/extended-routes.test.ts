import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { MEMORY_PORT, type MemoryPort } from '@nsym/contract-memory';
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

describe('@nsym/server extended routes (proposals, releases, evals, diagnostics, memory, budget)', () => {
  it('exposes closed-policy HTTP routes for diagnostics, evals, proposals, releases, memory, and kill-switch with role checks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nsym-server-ext-'));
    writeFileSync(
      join(dir, 'workspace.json'),
      JSON.stringify({
        level: 'review',
        profile: 'test',
        kits: [
          '@nsym/kit-tenancy@0.1.0',
          '@nsym/kit-secrets@0.1.0',
          '@nsym/kit-injection-guard@0.1.0',
          '@nsym/kit-budget@0.1.0',
          '@nsym/kit-tasks@0.1.0',
          '@nsym/kit-intake@0.1.0',
          '@nsym/kit-tool-gateway@0.1.0',
          '@nsym/kit-harness@0.1.0',
          '@nsym/kit-diagnostics@0.1.0',
          '@nsym/kit-evals@0.1.0',
          '@nsym/kit-release-manager@0.1.0',
          '@nsym/kit-proposals@0.1.0',
          '@nsym/kit-memory@0.1.0',
        ],
        grants: { systemStore: ['tenancy'] },
        kitConfigs: {
          proposals: { heldOutSuite: 'held-gate' },
        },
      })
    );

    const draftTurn = (instructions: string) => (request: { messages: { content: string }[] }) => {
      const data = JSON.parse(request.messages[1]!.content) as { corrections: { feedbackId: string }[] };
      return {
        modelId: 'scripted-v1',
        structured: {
          instructions,
          addressed: data.corrections.map((c) => ({ feedbackId: c.feedbackId, rationale: 'Updated policy rule.' })),
        },
        toolCalls: [],
        usage: { inputTokens: 100, outputTokens: 30, costUsd: 0.001 },
        finishReason: 'stop',
      };
    };

    const booted = await openServerWorkspace(dir, {
      fallbackRoot: repoRoot,
      env: {},
      runtimeOverrides: {
        model: {
          turns: [
            { text: 'Missing status details.' }, // run 1 (bad)
            { text: 'Status: healthy.' }, // run 2 (good, captured)
            { text: 'Status: healthy.' }, // evals.suites.run
            draftTurn('Always include the exact status clearly.'), // proposals.draft #1
            { text: 'Status: healthy.' }, // eval during proposals.draft #1
            { text: 'Status: healthy.' }, // releases.evaluate
            draftTurn('Always include the exact status and timestamp.'), // proposals.draft #2 (rejected)
            { text: 'Status: healthy.' }, // eval during proposals.draft #2
          ],
        },
      },
    });

    const opToken = 'tok-op';
    const clientToken = 'tok-client';
    const handle = createOperatorServer({
      kernel: booted.kernel,
      tokens: {
        [opToken]: { tenantId: 't1', actorId: 'ops-1', roles: ['operator', 'approver'] },
        [clientToken]: { tenantId: 't1', actorId: 'user-1', roles: ['client'] },
      },
    });
    const { url } = await handle.listen();

    try {
      // 1. budget@1 kill-switch + role check
      const ks0 = await reqJson(url, 'GET', '/budget/kill-switch', clientToken);
      assert.equal(ks0.status, 200);
      assert.equal(ks0.body.enabled, false);

      const ksDenied = await reqJson(url, 'POST', '/budget/kill-switch', clientToken, { enabled: true });
      assert.equal(ksDenied.status, 403);
      assert.equal(ksDenied.body.error, 'FORBIDDEN');

      const ksOn = await reqJson(url, 'POST', '/budget/kill-switch', opToken, { enabled: true, reason: 'drill' });
      assert.equal(ksOn.status, 200);
      assert.equal(ksOn.body.enabled, true);

      const ksOff = await reqJson(url, 'POST', '/budget/kill-switch', opToken, { enabled: false });
      assert.equal(ksOff.status, 200);
      assert.equal(ksOff.body.enabled, false);

      // Seed active agent definition so proposals & releases can operate
      const executor = booted.kernel.requirePort<{
        registerAgentDef: (ctx: unknown, input: { name: string; instructions: string; activate?: boolean }) => Promise<{ id: string }>;
        setActiveAgentDef: (ctx: unknown, input: { name: string; agentDefId: string }) => Promise<unknown>;
      }>('executor@1');
      const setupCtx = booted.kernel.createContext({ tenantId: 't1', actorId: 'ops-1' });
      const baseDef = await executor.registerAgentDef(setupCtx, {
        name: 'assistant',
        instructions: 'Answer concisely.',
        activate: true,
      });
      await executor.setActiveAgentDef(setupCtx, { name: 'assistant', agentDefId: baseDef.id });

      // Bootstrap base release over HTTP
      const rel1Res = await reqJson(url, 'POST', '/releases', opToken, {
        name: 'assistant',
        agentDefId: baseDef.id,
      });
      assert.equal(rel1Res.status, 201);
      const rel1Id = (rel1Res.body.release as { id: string }).id;
      const bootProm = await reqJson(url, 'POST', `/releases/${rel1Id}/promote`, opToken, { bootstrap: true });
      assert.equal(bootProm.status, 200);
      const activeRes = await reqJson(url, 'GET', '/releases/active?name=assistant', clientToken);
      assert.equal(activeRes.status, 200);
      assert.equal((activeRes.body.release as { id: string }).id, rel1Id);

      // 2. diagnostics@1: run 2 tasks, inspect runs/sessions/reports, record feedback
      const t1 = await reqJson(url, 'POST', '/tasks', opToken, { prompt: 'Check status 1', run: true });
      assert.equal(t1.status, 201);
      const task1Id = (t1.body.task as { id: string }).id;
      const sess1Id = t1.body.sessionId as string;

      const t2 = await reqJson(url, 'POST', '/tasks', opToken, { prompt: 'Check status 2', run: true });
      assert.equal(t2.status, 201);
      const task2Id = (t2.body.task as { id: string }).id;

      const runsRes = await reqJson(url, 'GET', '/diagnostics/runs', clientToken);
      assert.equal(runsRes.status, 200);
      const runs = runsRes.body.runs as { runId: string; taskId: string }[];
      assert.equal(runs.length, 2);
      const run1 = runs.find((r) => r.taskId === task1Id)!;
      const run2 = runs.find((r) => r.taskId === task2Id)!;

      const fbRes = await reqJson(url, 'POST', '/diagnostics/feedback', clientToken, {
        runId: run1.runId,
        rating: 'down',
        correction: 'Always include exact status.',
        labels: ['clarity'],
      });
      assert.equal(fbRes.status, 201);

      const runDetail = await reqJson(url, 'GET', `/diagnostics/runs/${run1.runId}`, clientToken);
      assert.equal(runDetail.status, 200);
      assert.equal((runDetail.body.feedback as unknown[]).length, 1);

      const repRes = await reqJson(url, 'GET', '/diagnostics/reports?by=category', clientToken);
      assert.equal(repRes.status, 200);
      assert.ok(repRes.body.report);

      const sessList = await reqJson(url, 'GET', '/diagnostics/sessions', clientToken);
      assert.equal(sessList.status, 200);
      assert.ok((sessList.body.sessions as unknown[]).length >= 1);

      const sessGet = await reqJson(url, 'GET', `/diagnostics/sessions/${sess1Id}`, clientToken);
      assert.equal(sessGet.status, 200);

      // 3. evals@1: capture held-out case, list suites/cases, run suite, fetch run report
      const capDenied = await reqJson(url, 'POST', '/evals/capture', clientToken, {
        suite: 'held-gate',
        runId: run2.runId,
      });
      assert.equal(capDenied.status, 403);

      const capRes = await reqJson(url, 'POST', '/evals/capture', opToken, {
        suite: 'held-gate',
        runId: run2.runId,
        heldOut: true,
        expect: { outputIncludes: ['healthy'] },
      });
      assert.equal(capRes.status, 201);

      const suitesRes = await reqJson(url, 'GET', '/evals/suites', clientToken);
      assert.equal(suitesRes.status, 200);
      assert.equal((suitesRes.body.suites as { suite: string }[])[0]?.suite, 'held-gate');

      const casesRes = await reqJson(url, 'GET', '/evals/suites/held-gate/cases', clientToken);
      assert.equal(casesRes.status, 200);
      assert.equal((casesRes.body.cases as unknown[]).length, 1);

      const evalRunRes = await reqJson(url, 'POST', '/evals/suites/held-gate/run', opToken, {});
      assert.equal(evalRunRes.status, 200);
      const evalRunId = (evalRunRes.body.report as { id: string }).id;

      const evalGetRes = await reqJson(url, 'GET', `/evals/runs/${evalRunId}`, clientToken);
      assert.equal(evalGetRes.status, 200);
      assert.equal((evalGetRes.body.report as { id: string }).id, evalRunId);

      // 4. proposals@1 & releases@1: draft -> list/get -> evaluate -> promote -> rollback
      const propDenied = await reqJson(url, 'POST', '/proposals/draft', clientToken, { agentDefName: 'assistant' });
      assert.equal(propDenied.status, 403);

      const prop1Res = await reqJson(url, 'POST', '/proposals/draft', opToken, { agentDefName: 'assistant' });
      assert.equal(prop1Res.status, 201);
      const prop1 = prop1Res.body.proposal as { id: string; state: string; releaseId: string };
      assert.equal(prop1.state, 'evaluated');

      const propsList = await reqJson(url, 'GET', '/proposals?agentDefName=assistant', clientToken);
      assert.equal(propsList.status, 200);
      assert.equal((propsList.body.proposals as unknown[]).length, 1);

      const propGet = await reqJson(url, 'GET', `/proposals/${prop1.id}`, clientToken);
      assert.equal(propGet.status, 200);

      const evalRel = await reqJson(url, 'POST', `/releases/${prop1.releaseId}/evaluate`, opToken, {
        suite: 'held-gate',
      });
      assert.equal(evalRel.status, 200);
      assert.equal((evalRel.body.release as { gate?: { passed: boolean } }).gate?.passed, true);

      const promRel = await reqJson(url, 'POST', `/releases/${prop1.releaseId}/promote`, opToken, {});
      assert.equal(promRel.status, 200);
      assert.equal((promRel.body.release as { state: string }).state, 'active');

      const rbRel = await reqJson(url, 'POST', '/releases/rollback', opToken, {
        name: 'assistant',
        reason: 'canary rollback',
      });
      assert.equal(rbRel.status, 200);
      assert.equal((rbRel.body.release as { id: string }).id, rel1Id);

      // Draft a second proposal and reject it over HTTP
      const prop2Res = await reqJson(url, 'POST', '/proposals/draft', opToken, { agentDefName: 'assistant' });
      assert.equal(prop2Res.status, 201);
      const prop2 = prop2Res.body.proposal as { id: string };
      const rejRes = await reqJson(url, 'POST', `/proposals/${prop2.id}/reject`, opToken, {
        reason: 'not needed yet',
      });
      assert.equal(rejRes.status, 200);
      assert.equal((rejRes.body.proposal as { state: string }).state, 'rejected');

      // 5. memory@1: list, get, verify, invalidate + role enforcement
      const memory = booted.kernel.requirePort<MemoryPort>(MEMORY_PORT);
      await memory.admitClaim(setupCtx, {
        id: 'mem-1',
        kind: 'fact',
        title: 'Escalation SLA',
        content: { minutes: 15 },
        source: 'manual',
      });

      const memList = await reqJson(url, 'GET', '/memory/claims?status=candidate&kind=fact', opToken);
      assert.equal(memList.status, 200);
      assert.equal((memList.body.claims as { id: string }[])[0]?.id, 'mem-1');

      const memGet = await reqJson(url, 'GET', '/memory/claims/mem-1', opToken);
      assert.equal(memGet.status, 200);

      const memVerifyDenied = await reqJson(url, 'POST', '/memory/claims/mem-1/verify', clientToken);
      assert.equal(memVerifyDenied.status, 403);

      const memVerify = await reqJson(url, 'POST', '/memory/claims/mem-1/verify', opToken);
      assert.equal(memVerify.status, 200);
      assert.equal((memVerify.body.claim as { status: string }).status, 'verified');

      const memInv = await reqJson(url, 'POST', '/memory/claims/mem-1/invalidate', opToken, { reason: 'outdated' });
      assert.equal(memInv.status, 200);
      assert.equal((memInv.body.claim as { status: string }).status, 'invalidated');
    } finally {
      await handle.close();
      await booted.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns 503 PORT_UNAVAILABLE for newly wired routes when those optional kits are not loaded', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nsym-server-unplugged-'));
    writeFileSync(
      join(dir, 'workspace.json'),
      JSON.stringify({
        level: 'review',
        profile: 'test',
        kits: [
          '@nsym/kit-tenancy@0.1.0',
          '@nsym/kit-secrets@0.1.0',
          '@nsym/kit-injection-guard@0.1.0',
          '@nsym/kit-budget@0.1.0',
          '@nsym/kit-tasks@0.1.0',
          '@nsym/kit-intake@0.1.0',
          '@nsym/kit-tool-gateway@0.1.0',
          '@nsym/kit-harness@0.1.0',
        ],
        grants: { systemStore: ['tenancy'] },
      })
    );
    const booted = await openServerWorkspace(dir, {
      fallbackRoot: repoRoot,
      env: {},
      runtimeOverrides: { model: { turns: [] } },
    });
    const token = 'tok-op';
    const handle = createOperatorServer({
      kernel: booted.kernel,
      tokens: { [token]: { tenantId: 't1', actorId: 'ops-1', roles: ['operator'] } },
    });
    const { url } = await handle.listen();
    try {
      for (const path of ['/proposals', '/releases', '/evals/suites', '/diagnostics/runs', '/memory/claims']) {
        const res = await reqJson(url, 'GET', path, token);
        assert.equal(res.status, 503, `expected 503 for unplugged ${path}, got ${res.status}`);
        assert.equal(res.body.error, 'PORT_UNAVAILABLE');
      }
    } finally {
      await handle.close();
      await booted.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
