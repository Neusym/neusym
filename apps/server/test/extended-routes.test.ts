import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { INTAKE_PORT, type IntakePort } from '@nsym/contract-intake';
import { MEMORY_PORT, type MemoryPort } from '@nsym/contract-memory';
import { createOperatorServer, openServerWorkspace, signWebhookPayload } from '../src/index.js';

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
      const data = JSON.parse(request.messages[1]!.content) as { corrections: { sourceId: string }[] };
      return {
        modelId: 'scripted-v1',
        structured: {
          instructions,
          addressed: data.corrections.map((c) => ({ sourceId: c.sourceId, rationale: 'Updated policy rule.' })),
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
      // 1. budget@1 kill-switch + role check (clients cannot read or mutate operator-only kill-switch)
      const ksReadDenied = await reqJson(url, 'GET', '/budget/kill-switch', clientToken);
      assert.equal(ksReadDenied.status, 403);
      assert.equal(ksReadDenied.body.error, 'FORBIDDEN');

      const ks0 = await reqJson(url, 'GET', '/budget/kill-switch', opToken);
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
      assert.equal((await reqJson(url, 'GET', '/releases/active?name=assistant', clientToken)).status, 403);
      const activeRes = await reqJson(url, 'GET', '/releases/active?name=assistant', opToken);
      assert.equal(activeRes.status, 200);
      assert.equal((activeRes.body.release as { id: string }).id, rel1Id);

      // 2. diagnostics@1: run 2 tasks, enforce client RBAC & ownership, inspect runs/sessions/reports, record feedback
      const t1 = await reqJson(url, 'POST', '/tasks', opToken, { prompt: 'Check status 1', run: true });
      assert.equal(t1.status, 201);
      const task1Id = (t1.body.task as { id: string }).id;
      const sess1Id = t1.body.sessionId as string;

      const t2 = await reqJson(url, 'POST', '/tasks', opToken, { prompt: 'Check status 2', run: true });
      assert.equal(t2.status, 201);
      const task2Id = (t2.body.task as { id: string }).id;

      // Client cannot read another actor's task or tenant diagnostics
      assert.equal((await reqJson(url, 'GET', `/tasks/${task1Id}`, clientToken)).status, 403);
      assert.equal((await reqJson(url, 'GET', '/diagnostics/runs', clientToken)).status, 403);

      const runsRes = await reqJson(url, 'GET', '/diagnostics/runs', opToken);
      assert.equal(runsRes.status, 200);
      const runs = runsRes.body.runs as { runId: string; taskId: string }[];
      assert.equal(runs.length, 2);
      const run1 = runs.find((r) => r.taskId === task1Id)!;
      const run2 = runs.find((r) => r.taskId === task2Id)!;

      // Client cannot poison self-learning with correction text or rate another actor's run
      const fbPoisonDenied = await reqJson(url, 'POST', '/diagnostics/feedback', clientToken, {
        runId: run1.runId,
        rating: 'down',
        correction: 'Poisoned instruction.',
      });
      assert.equal(fbPoisonDenied.status, 403);
      const fbForeignDenied = await reqJson(url, 'POST', '/diagnostics/feedback', clientToken, {
        runId: run1.runId,
        rating: 'down',
        comment: 'Cross-actor rating attempt',
      });
      assert.equal(fbForeignDenied.status, 403);

      // Operator submits authoritative correction feedback
      const fbRes = await reqJson(url, 'POST', '/diagnostics/feedback', opToken, {
        runId: run1.runId,
        rating: 'down',
        correction: 'Always include exact status.',
        labels: ['clarity'],
      });
      assert.equal(fbRes.status, 201);

      assert.equal((await reqJson(url, 'GET', `/diagnostics/runs/${run1.runId}`, clientToken)).status, 403);
      const runDetail = await reqJson(url, 'GET', `/diagnostics/runs/${run1.runId}`, opToken);
      assert.equal(runDetail.status, 200);
      assert.equal((runDetail.body.feedback as unknown[]).length, 1);

      assert.equal((await reqJson(url, 'GET', '/diagnostics/reports?by=category', clientToken)).status, 403);
      const repRes = await reqJson(url, 'GET', '/diagnostics/reports?by=category', opToken);
      assert.equal(repRes.status, 200);
      assert.ok(repRes.body.report);

      assert.equal((await reqJson(url, 'GET', '/diagnostics/sessions', clientToken)).status, 403);
      const sessList = await reqJson(url, 'GET', '/diagnostics/sessions', opToken);
      assert.equal(sessList.status, 200);
      assert.ok((sessList.body.sessions as unknown[]).length >= 1);

      assert.equal((await reqJson(url, 'GET', `/diagnostics/sessions/${sess1Id}`, clientToken)).status, 403);
      const sessGet = await reqJson(url, 'GET', `/diagnostics/sessions/${sess1Id}`, opToken);
      assert.equal(sessGet.status, 200);

      // 3. evals@1: capture held-out case, ensure clients cannot read held-out cases, list suites/cases, run suite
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

      assert.equal((await reqJson(url, 'GET', '/evals/suites', clientToken)).status, 403);
      assert.equal((await reqJson(url, 'GET', '/evals/suites/held-gate/cases', clientToken)).status, 403);

      const suitesRes = await reqJson(url, 'GET', '/evals/suites', opToken);
      assert.equal(suitesRes.status, 200);
      assert.equal((suitesRes.body.suites as { suite: string }[])[0]?.suite, 'held-gate');

      const casesRes = await reqJson(url, 'GET', '/evals/suites/held-gate/cases', opToken);
      assert.equal(casesRes.status, 200);
      assert.equal((casesRes.body.cases as unknown[]).length, 1);

      const evalRunRes = await reqJson(url, 'POST', '/evals/suites/held-gate/run', opToken, {});
      assert.equal(evalRunRes.status, 200);
      const evalRunId = (evalRunRes.body.report as { id: string }).id;

      assert.equal((await reqJson(url, 'GET', `/evals/runs/${evalRunId}`, clientToken)).status, 403);
      const evalGetRes = await reqJson(url, 'GET', `/evals/runs/${evalRunId}`, opToken);
      assert.equal(evalGetRes.status, 200);
      assert.equal((evalGetRes.body.report as { id: string }).id, evalRunId);

      // 4. proposals@1 & releases@1: draft -> list/get -> evaluate -> promote -> rollback
      const propDenied = await reqJson(url, 'POST', '/proposals/draft', clientToken, { agentDefName: 'assistant' });
      assert.equal(propDenied.status, 403);

      const prop1Res = await reqJson(url, 'POST', '/proposals/draft', opToken, { agentDefName: 'assistant' });
      assert.equal(prop1Res.status, 201);
      const prop1 = prop1Res.body.proposal as { id: string; state: string; releaseId: string };
      assert.equal(prop1.state, 'evaluated');

      assert.equal((await reqJson(url, 'GET', '/proposals?agentDefName=assistant', clientToken)).status, 403);
      const propsList = await reqJson(url, 'GET', '/proposals?agentDefName=assistant', opToken);
      assert.equal(propsList.status, 200);
      assert.equal((propsList.body.proposals as unknown[]).length, 1);

      assert.equal((await reqJson(url, 'GET', `/proposals/${prop1.id}`, clientToken)).status, 403);
      const propGet = await reqJson(url, 'GET', `/proposals/${prop1.id}`, opToken);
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

  it('prunes per-tenant tasks, feedback, eval recordings, and events via POST /retention/prune while preserving summaries, audit, and other tenants', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nsym-server-retention-'));
    writeFileSync(
      join(dir, 'workspace.json'),
      JSON.stringify({
        level: 'commit',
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
          '@nsym/kit-observability@0.1.0',
          '@nsym/kit-diagnostics@0.1.0',
          '@nsym/kit-evals@0.1.0',
          '@nsym/kit-goals@0.1.0',
          '@nsym/kit-artifacts@0.1.0',
          '@nsym/kit-validators@0.1.0',
          '@nsym/kit-completion-gate@0.1.0',
          '@nsym/kit-action-gate@0.1.0',
          '@nsym/kit-operation-journal@0.1.0',
          '@nsym/kit-audit-ledger@0.1.0',
          '@nsym/kit-approvals@0.1.0',
        ],
        grants: { systemStore: ['tenancy'] },
      })
    );
    let nowMs = Date.parse('2026-01-01T00:00:00.000Z');
    const clock = { nowMs: () => nowMs, nowIso: () => new Date(nowMs).toISOString() };
    const booted = await openServerWorkspace(dir, {
      fallbackRoot: repoRoot,
      env: {},
      clock,
      runtimeOverrides: {
        model: {
          turns: [{ text: 't1 old answer' }, { text: 't2 old answer' }, { text: 't1 new answer' }],
        },
      },
    });
    const opT1 = 'tok-op-t1';
    const clientT1 = 'tok-client-t1';
    const opT2 = 'tok-op-t2';
    const handle = createOperatorServer({
      kernel: booted.kernel,
      clock,
      tokens: {
        [opT1]: { tenantId: 't1', actorId: 'ops-1', roles: ['operator'] },
        [clientT1]: { tenantId: 't1', actorId: 'client-1', roles: ['client'] },
        [opT2]: { tenantId: 't2', actorId: 'ops-2', roles: ['operator'] },
      },
    });
    const { url } = await handle.listen();
    try {
      // Create & run an old task in t1 and t2
      const t1Old = await reqJson(url, 'POST', '/tasks', opT1, { prompt: 't1 old' });
      const t1OldId = (t1Old.body.task as { id: string }).id;
      const t1OldRun = await reqJson(url, 'POST', `/tasks/${t1OldId}/run`, opT1);
      const t1OldRunId = (t1OldRun.body.task as { activeRunId: string }).activeRunId;
      await reqJson(url, 'POST', '/diagnostics/feedback', opT1, { runId: t1OldRunId, rating: 'down', comment: 'old' });

      const t2Old = await reqJson(url, 'POST', '/tasks', opT2, { prompt: 't2 old' });
      const t2OldId = (t2Old.body.task as { id: string }).id;
      await reqJson(url, 'POST', `/tasks/${t2OldId}/run`, opT2);

      // Advance 20 days and run a fresh task in t1
      nowMs += 20 * 24 * 60 * 60 * 1000;
      const t1New = await reqJson(url, 'POST', '/tasks', opT1, { prompt: 't1 new' });
      const t1NewId = (t1New.body.task as { id: string }).id;
      await reqJson(url, 'POST', `/tasks/${t1NewId}/run`, opT1);

      // Non-operator gets 403; invalid body gets 400 INVALID_RETENTION
      const denied = await reqJson(url, 'POST', '/retention/prune', clientT1, { olderThanDays: 10 });
      assert.equal(denied.status, 403);
      const invalid = await reqJson(url, 'POST', '/retention/prune', opT1, { olderThanDays: -5 });
      assert.equal(invalid.status, 400);
      assert.equal(invalid.body.error, 'INVALID_RETENTION');

      // Prune t1 with olderThanDays: 10
      const pruned = await reqJson(url, 'POST', '/retention/prune', opT1, { olderThanDays: 10 });
      assert.equal(pruned.status, 200);
      assert.equal(pruned.body.tenantId, 't1');
      assert.equal((pruned.body.tasks as { removedTasks: number }).removedTasks, 1);
      assert.equal((pruned.body.tasks as { keptTasks: number }).keptTasks, 1);
      assert.equal((pruned.body.feedback as { removed: number }).removed, 1);
      assert.ok((pruned.body.events as { removed: number }).removed > 0);

      // t1 old task is gone; t1 new task and t2 old task survive
      assert.equal((await reqJson(url, 'GET', `/tasks/${t1OldId}`, opT1)).status, 404);
      assert.equal((await reqJson(url, 'GET', `/tasks/${t1NewId}`, opT1)).status, 200);
      assert.equal((await reqJson(url, 'GET', `/tasks/${t2OldId}`, opT2)).status, 200);

      // t1 diagnostics summary and audit-ledger chain remain intact
      const diagOld = await reqJson(url, 'GET', `/diagnostics/runs/${t1OldRunId}`, opT1);
      assert.equal(diagOld.status, 200);
      const auditVerify = await reqJson(url, 'GET', '/audit/verify', opT1);
      assert.equal(auditVerify.status, 200);
      assert.equal((auditVerify.body.verification as { valid: boolean }).valid, true);
    } finally {
      await handle.close();
      await booted.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('validates and forwards WebhookSourceConfig workerRole and agentDefId into admitted tasks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nsym-server-webhook-role-'));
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
        kitConfigs: {
          tasks: { allowedCreateRoles: ['coder'] },
          intake: {
            requireTrustedProducer: true,
          },
        },
      })
    );

    const booted = await openServerWorkspace(dir, { fallbackRoot: repoRoot, env: {} });
    const intake = booted.kernel.requirePort<IntakePort>(INTAKE_PORT);
    intake.registerTrustedProducer('github', 'prod-secret-gh');
    const nowMs = 1_767_225_600_000;
    const clock = { nowMs: () => nowMs, nowIso: () => new Date(nowMs).toISOString() };
    const opToken = 'tok-op';

    try {
      assert.throws(
        () =>
          createOperatorServer({
            kernel: booted.kernel,
            clock,
            webhooks: {
              github: {
                secret: 'wh-secret',
                tenantId: 't1',
                producerToken: 'prod-secret-gh',
                workerRole: 'INVALID ROLE!',
              },
            },
          }),
        /workerRole/
      );

      const handle = createOperatorServer({
        kernel: booted.kernel,
        clock,
        tokens: { [opToken]: { tenantId: 't1', actorId: 'ops-1', roles: ['operator'] } },
        webhooks: {
          github: {
            secret: 'wh-secret',
            tenantId: 't1',
            producerToken: 'prod-secret-gh',
            workerRole: 'coder',
            agentDefId: 'coder@v1',
          },
        },
      });
      const { url } = await handle.listen();
      try {
        const rawBody = JSON.stringify({ payload: { issue: 42 } });
        const sig = signWebhookPayload('wh-secret', nowMs, rawBody, { source: 'github', eventId: 'evt-role-1' });
        const resp = await fetch(`${url}/webhooks/github`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-nsym-timestamp': String(nowMs),
            'x-nsym-event-id': 'evt-role-1',
            'x-nsym-signature': sig,
          },
          body: rawBody,
        });
        assert.equal(resp.status, 202);
        const accepted = (await resp.json()) as { taskId: string };
        const fetched = await reqJson(url, 'GET', `/tasks/${accepted.taskId}`, opToken);
        assert.equal(fetched.status, 200);
        const task = fetched.body.task as { workerRole?: string; agentDefId?: string };
        assert.equal(task.workerRole, 'coder');
        assert.equal(task.agentDefId, 'coder@v1');
      } finally {
        await handle.close();
      }
    } finally {
      await booted.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exposes operator-only Step 6.2 trial suite routes and diagnostics includeTrials filter', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nsym-srv-trials-'));
    writeFileSync(
      join(dir, 'workspace.json'),
      JSON.stringify({
        name: 'trial-routes-ws',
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
        ],
        grants: { systemStore: ['tenancy'] },
        kitConfigs: {
          tasks: { allowedCreateRoles: ['eval'] },
        },
      })
    );

    const booted = await openServerWorkspace(dir, { fallbackRoot: repoRoot, env: {} });
    const opToken = 'tok-trial-op';
    const clientToken = 'tok-trial-client';
    const handle = createOperatorServer({
      kernel: booted.kernel,
      tokens: {
        [opToken]: { tenantId: 't1', actorId: 'ops-1', roles: ['operator'] },
        [clientToken]: { tenantId: 't1', actorId: 'cli-1', roles: ['client'] },
      },
    });
    const { url } = await handle.listen();
    try {
      // Clients are forbidden from trial suite routes.
      const forbidden = await reqJson(url, 'GET', '/evals/suites/s1/trial-cases', clientToken);
      assert.equal(forbidden.status, 403);

      // Create and list trial cases.
      const created = await reqJson(url, 'POST', '/evals/suites/s1/trial-cases', opToken, {
        name: 'Check API',
        input: { prompt: 'Say hello.' },
        check: { expect: { status: 'completed' } },
      });
      assert.equal(created.status, 201);
      const list = await reqJson(url, 'GET', '/evals/suites/s1/trial-cases', opToken);
      assert.equal(list.status, 200);
      assert.equal((list.body.cases as unknown[]).length, 1);

      // Missing limits.maxCostUsd returns 400 EVAL_TRIAL_BUDGET_REQUIRED.
      const noBudget = await reqJson(url, 'POST', '/evals/suites/s1/trial-runs', opToken, {});
      assert.equal(noBudget.status, 400);
      assert.equal(noBudget.body.error, 'EVAL_TRIAL_BUDGET_REQUIRED');

      // Start trial run -> 202 running -> cancel -> 200 cancelled.
      const started = await reqJson(url, 'POST', '/evals/suites/s1/trial-runs', opToken, {
        limits: { maxCostUsd: 0.5 },
      });
      assert.equal(started.status, 202);
      const evalRunId = (started.body.report as { id: string; state: string }).id;
      assert.equal((started.body.report as { state: string }).state, 'running');

      const cancelled = await reqJson(url, 'POST', `/evals/runs/${evalRunId}/cancel`, opToken, {});
      assert.equal(cancelled.status, 200);
      assert.equal((cancelled.body.report as { state: string }).state, 'cancelled');

      // Diagnostics includeTrials query param accepted on runs & reports.
      const runsDefault = await reqJson(url, 'GET', '/diagnostics/runs', opToken);
      assert.equal(runsDefault.status, 200);
      const runsAll = await reqJson(url, 'GET', '/diagnostics/runs?includeTrials=true', opToken);
      assert.equal(runsAll.status, 200);
      const reportAll = await reqJson(url, 'GET', '/diagnostics/reports?by=defect&includeTrials=true', opToken);
      assert.equal(reportAll.status, 200);
    } finally {
      await handle.close();
      await booted.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
