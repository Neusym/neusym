import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { BLACKBOARD_PORT, type BlackboardPort } from '@neusym/contract-blackboard';
import { INTAKE_PORT, type IntakePort } from '@neusym/contract-intake';
import { MEMORY_PORT, type MemoryPort } from '@neusym/contract-memory';
import { createOperatorServer, openServerWorkspace, signWebhookPayload } from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');
const hasProposalsAndReleases =
  existsSync(join(repoRoot, 'kits/assurance/proposals/src')) &&
  existsSync(join(repoRoot, 'kits/assurance/release-manager/src'));
const hasSagaKit = existsSync(join(repoRoot, 'kits/runtime/saga/src'));
const hasA2aBridgeKit = existsSync(join(repoRoot, 'kits/collaboration/a2a-bridge/src'));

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

describe('@neusym/server extended routes (proposals, releases, evals, diagnostics, memory, budget)', () => {
  it(
    'exposes closed-policy HTTP routes for diagnostics, evals, proposals, releases, memory, and kill-switch with role checks',
    { skip: !hasProposalsAndReleases && 'EE proposals/release-manager kits not present in OSS checkout' },
    async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-server-ext-'));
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
          '@neusym/kit-evals@0.1.0',
          '@neusym/kit-release-manager@0.1.0',
          '@neusym/kit-proposals@0.1.0',
          '@neusym/kit-memory@0.1.0',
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
            { text: 'Status: healthy.' }, // releases.evaluate of the canary candidate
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

      // Direct HTTP activation bypass is blocked with 409 RELEASE_GATE_REQUIRED while release-manager is loaded;
      // registering an inactive candidate version remains allowed.
      const bypassAttempt = await reqJson(url, 'POST', '/agent-defs', opToken, {
        name: 'assistant',
        instructions: 'Bypass release gate directly.',
        activate: true,
      });
      assert.equal(bypassAttempt.status, 409);
      assert.equal(bypassAttempt.body.error, 'RELEASE_GATE_REQUIRED');

      const candidateRegister = await reqJson(url, 'POST', '/agent-defs', opToken, {
        name: 'assistant',
        instructions: 'Registered candidate awaiting release evaluation.',
      });
      assert.equal(candidateRegister.status, 201);
      assert.equal(candidateRegister.body.active, undefined);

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

      // Defect routing is a read for operators and approvers; the static segment is not a proposal id.
      assert.equal((await reqJson(url, 'GET', '/proposals/route-defects', clientToken)).status, 403);
      const routed = await reqJson(url, 'GET', '/proposals/route-defects?limit=5', opToken);
      assert.equal(routed.status, 200);
      assert.ok(Array.isArray(routed.body.routes));
      const badLimit = await reqJson(url, 'GET', '/proposals/route-defects?limit=0', opToken);
      assert.deepEqual([badLimit.status, badLimit.body.error], [400, 'INVALID_URL']);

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

      // Canaries over HTTP: started on an evaluated candidate by id, read and stopped by name.
      const canaryDef = await executor.registerAgentDef(setupCtx, { name: 'assistant', instructions: 'Answer concisely, citing the status.' });
      const prop3 = (await reqJson(url, 'POST', '/releases', opToken, { name: 'assistant', agentDefId: canaryDef.id })).body.release as {
        id: string;
      };
      const prop3ReleaseId = prop3.id;
      assert.equal((await reqJson(url, 'POST', `/releases/${prop3ReleaseId}/evaluate`, opToken, { suite: 'held-gate' })).status, 200);
      assert.equal((await reqJson(url, 'POST', `/releases/${prop3ReleaseId}/canary`, clientToken, {})).status, 403);
      const canaryStart = await reqJson(url, 'POST', `/releases/${prop3ReleaseId}/canary`, opToken, {
        policy: { stagesPercent: [10, 100], minSamplesPerStage: 5 },
      });
      assert.equal(canaryStart.status, 200, JSON.stringify(canaryStart.body));
      assert.equal((canaryStart.body.release as { state: string }).state, 'canary');
      const canaryGet = await reqJson(url, 'GET', '/releases/assistant/canary', opToken);
      assert.equal(canaryGet.status, 200);
      assert.equal((canaryGet.body.release as { id: string }).id, prop3ReleaseId);
      assert.equal((await reqJson(url, 'POST', '/releases/assistant/canary/abort', opToken, {})).status, 400);
      const aborted = await reqJson(url, 'POST', '/releases/assistant/canary/abort', opToken, { reason: 'error budget' });
      assert.equal(aborted.status, 200);
      assert.deepEqual(
        [(aborted.body.release as { state: string }).state, (aborted.body.release as { revokeReason?: string }).revokeReason],
        ['rolled_back', 'error budget']
      );
      assert.equal((await reqJson(url, 'GET', '/releases/assistant/canary', opToken)).status, 404);
      const abortAgain = await reqJson(url, 'POST', '/releases/assistant/canary/abort', opToken, { reason: 'again' });
      assert.deepEqual([abortAgain.status, abortAgain.body.error], [409, 'CANARY_NOT_ACTIVE']);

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
    const dir = mkdtempSync(join(tmpdir(), 'neusym-server-unplugged-'));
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
      for (const path of [
        '/proposals',
        '/releases',
        '/evals/suites',
        '/diagnostics/runs',
        '/diagnostics/defect-definitions',
        '/diagnostics/defects',
        '/blackboard/leases',
        '/memory/claims',
      ]) {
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
    const dir = mkdtempSync(join(tmpdir(), 'neusym-server-retention-'));
    writeFileSync(
      join(dir, 'workspace.json'),
      JSON.stringify({
        level: 'commit',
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
          '@neusym/kit-observability@0.1.0',
          '@neusym/kit-diagnostics@0.1.0',
          '@neusym/kit-evals@0.1.0',
          '@neusym/kit-goals@0.1.0',
          '@neusym/kit-artifacts@0.1.0',
          '@neusym/kit-validators@0.1.0',
          '@neusym/kit-completion-gate@0.1.0',
          '@neusym/kit-action-gate@0.1.0',
          '@neusym/kit-operation-journal@0.1.0',
          '@neusym/kit-audit-ledger@0.1.0',
          '@neusym/kit-approvals@0.1.0',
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
      assert.equal(auditVerify.body.auditChainVerified, true);
    } finally {
      await handle.close();
      await booted.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('validates and forwards WebhookSourceConfig workerRole and agentDefId into admitted tasks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-server-webhook-role-'));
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
    await intake.registerTrustedProducer(booted.kernel.createContext({ tenantId: 't1' }), 'github', 'prod-secret-gh');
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
            'x-neusym-timestamp': String(nowMs),
            'x-neusym-event-id': 'evt-role-1',
            'x-neusym-signature': sig,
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
    const dir = mkdtempSync(join(tmpdir(), 'neusym-srv-trials-'));
    writeFileSync(
      join(dir, 'workspace.json'),
      JSON.stringify({
        name: 'trial-routes-ws',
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
          '@neusym/kit-evals@0.1.0',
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

  it('R1-4: exposes closed-policy HTTP routes for defect definitions, run defect tags, suite configuration/locking, and blackboard leases with RBAC', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-srv-r14-'));
    writeFileSync(
      join(dir, 'workspace.json'),
      JSON.stringify({
        name: 'r14-routes-ws',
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
          '@neusym/kit-evals@0.1.0',
          '@neusym/kit-blackboard@0.1.0',
        ],
        grants: { systemStore: ['tenancy'] },
        kitConfigs: {
          tasks: { allowedCreateRoles: ['eval'] },
        },
      })
    );

    const booted = await openServerWorkspace(dir, {
      fallbackRoot: repoRoot,
      env: {},
      runtimeOverrides: {
        model: { turns: [{ text: 'First answer.' }] },
      },
    });
    const opToken = 'tok-r14-op';
    const apprToken = 'tok-r14-appr';
    const clientToken = 'tok-r14-client';
    const handle = createOperatorServer({
      kernel: booted.kernel,
      tokens: {
        [opToken]: { tenantId: 't1', actorId: 'ops-1', roles: ['operator'] },
        [apprToken]: { tenantId: 't1', actorId: 'appr-1', roles: ['approver'] },
        [clientToken]: { tenantId: 't1', actorId: 'cli-1', roles: ['client'] },
      },
    });
    const { url } = await handle.listen();
    try {
      // Seed one real run so defect tagging has a recorded run
      const createdTask = await reqJson(url, 'POST', '/tasks', opToken, { prompt: 'Run once', run: true });
      assert.equal(createdTask.status, 201);
      const runId = (createdTask.body.task as { activeRunId: string }).activeRunId;
      const taskId = (createdTask.body.task as { id: string }).id;

      // 1. Defect definitions: operator-only POST, operator/approver GET, client 403
      assert.equal((await reqJson(url, 'GET', '/diagnostics/defect-definitions', clientToken)).status, 403);
      assert.equal(
        (
          await reqJson(url, 'POST', '/diagnostics/defect-definitions', clientToken, {
            id: 'missing_citation',
            title: 'Missing citation',
            severity: 'high',
          })
        ).status,
        403
      );
      assert.equal(
        (
          await reqJson(url, 'POST', '/diagnostics/defect-definitions', apprToken, {
            id: 'missing_citation',
            title: 'Missing citation',
            severity: 'high',
          })
        ).status,
        403
      );

      const badDef = await reqJson(url, 'POST', '/diagnostics/defect-definitions', opToken, {
        id: 'missing_citation',
        title: 'Missing citation',
        severity: 'extreme',
      });
      assert.equal(badDef.status, 400);
      assert.equal(badDef.body.error, 'INVALID_DEFECT_DEFINITION');

      const regDef = await reqJson(url, 'POST', '/diagnostics/defect-definitions', opToken, {
        id: 'missing_citation',
        title: 'Missing citation',
        severity: 'high',
        remediationTarget: 'agent_def',
        description: 'Response omitted required citation.',
      });
      assert.equal(regDef.status, 201);
      assert.equal((regDef.body.definition as { id: string; severity: string }).id, 'missing_citation');

      const listDefs = await reqJson(url, 'GET', '/diagnostics/defect-definitions', apprToken);
      assert.equal(listDefs.status, 200);
      assert.equal((listDefs.body.definitions as { id: string }[]).length, 1);
      assert.equal((listDefs.body.definitions as { id: string }[])[0]?.id, 'missing_citation');

      // 2. Run defects: operator/approver GET & POST, client 403, missing run -> 404, missing def -> 404
      assert.equal((await reqJson(url, 'GET', '/diagnostics/defects', clientToken)).status, 403);
      assert.equal(
        (
          await reqJson(url, 'POST', '/diagnostics/defects', clientToken, {
            runId,
            defectId: 'missing_citation',
          })
        ).status,
        403
      );

      const missingRun = await reqJson(url, 'POST', '/diagnostics/defects', opToken, {
        runId: 'no-such-run',
        defectId: 'missing_citation',
      });
      assert.equal(missingRun.status, 404);
      assert.equal(missingRun.body.error, 'RUN_NOT_FOUND');

      const missingDef = await reqJson(url, 'POST', '/diagnostics/defects', opToken, {
        runId,
        defectId: 'unregistered_defect',
      });
      assert.equal(missingDef.status, 404);
      assert.equal(missingDef.body.error, 'DEFECT_NOT_DEFINED');

      const badSource = await reqJson(url, 'POST', '/diagnostics/defects', opToken, {
        runId,
        defectId: 'missing_citation',
        source: 'unknown-src',
      });
      assert.equal(badSource.status, 400);
      assert.equal(badSource.body.error, 'INVALID_DEFECT');

      const tagged = await reqJson(url, 'POST', '/diagnostics/defects', apprToken, {
        runId,
        defectId: 'missing_citation',
        source: 'person',
        summary: 'No evidence cited in summary.',
        dedupeKey: 'k-1',
      });
      assert.equal(tagged.status, 201);
      const taggedRec = tagged.body.defect as { id: string; runId: string; defectId: string; source: string };
      assert.equal(taggedRec.runId, runId);
      assert.equal(taggedRec.defectId, 'missing_citation');
      assert.equal(taggedRec.source, 'person');

      const listedDefects = await reqJson(
        url,
        'GET',
        `/diagnostics/defects?runId=${encodeURIComponent(runId)}&defectId=missing_citation&limit=10`,
        apprToken
      );
      assert.equal(listedDefects.status, 200);
      assert.equal((listedDefects.body.defects as { id: string }[]).length, 1);
      assert.equal((listedDefects.body.defects as { id: string }[])[0]?.id, taggedRec.id);

      const emptyAfterCursor = await reqJson(
        url,
        'GET',
        `/diagnostics/defects?afterId=${encodeURIComponent(taggedRec.id)}`,
        opToken
      );
      assert.equal(emptyAfterCursor.status, 200);
      assert.equal((emptyAfterCursor.body.defects as unknown[]).length, 0);

      // 3. Eval suite configuration & locking: operator-only POST, immutable heldOut & locked -> 409
      assert.equal(
        (await reqJson(url, 'POST', '/evals/suites/gate-v1/configure', clientToken, { heldOut: true })).status,
        403
      );
      assert.equal(
        (await reqJson(url, 'POST', '/evals/suites/gate-v1/configure', apprToken, { heldOut: true })).status,
        403
      );

      const badSuiteKind = await reqJson(url, 'POST', '/evals/suites/gate-v1/configure', opToken, { kind: 'bogus' });
      assert.equal(badSuiteKind.status, 400);
      assert.equal(badSuiteKind.body.error, 'INVALID_EVAL_SUITE');

      const configured = await reqJson(url, 'POST', '/evals/suites/gate-v1/configure', opToken, {
        kind: 'trial',
        heldOut: true,
        description: 'Held-out trial suite',
      });
      assert.equal(configured.status, 200);
      assert.deepEqual(
        {
          kind: (configured.body.suite as { kind?: string }).kind,
          heldOut: (configured.body.suite as { heldOut?: boolean }).heldOut,
        },
        { kind: 'trial', heldOut: true }
      );

      const unHeld = await reqJson(url, 'POST', '/evals/suites/gate-v1/configure', opToken, { heldOut: false });
      assert.equal(unHeld.status, 409);
      assert.equal(unHeld.body.error, 'EVAL_SUITE_HELD_OUT_IMMUTABLE');

      const locked = await reqJson(url, 'POST', '/evals/suites/gate-v1/configure', opToken, { locked: true });
      assert.equal(locked.status, 200);
      assert.equal((locked.body.suite as { locked?: boolean }).locked, true);

      const unlockAttempt = await reqJson(url, 'POST', '/evals/suites/gate-v1/configure', opToken, { locked: false });
      assert.equal(unlockAttempt.status, 409);
      assert.equal(unlockAttempt.body.error, 'EVAL_SUITE_LOCKED');

      const lockedCaseAttempt = await reqJson(url, 'POST', '/evals/suites/gate-v1/trial-cases', opToken, {
        name: 'Late case',
        input: { prompt: 'Should fail.' },
        check: { expect: { status: 'completed' } },
      });
      assert.equal(lockedCaseAttempt.status, 409);
      assert.equal(lockedCaseAttempt.body.error, 'EVAL_SUITE_LOCKED');

      // 4. Blackboard leases: operator-only GET with scope, task, and limit filtering
      assert.equal((await reqJson(url, 'GET', '/blackboard/leases', clientToken)).status, 403);
      assert.equal((await reqJson(url, 'GET', '/blackboard/leases', apprToken)).status, 403);

      const blackboard = booted.kernel.requirePort<BlackboardPort>(BLACKBOARD_PORT);
      const leaseCtxA = booted.kernel.createContext({
        tenantId: 't1',
        actorId: 'ops-1',
        runId,
        taskId,
      });
      const leaseCtxB = booted.kernel.createContext({
        tenantId: 't1',
        actorId: 'ops-1',
        runId: 'run-other',
        taskId: 'task-other',
      });
      const acqA = await blackboard.acquireLease(leaseCtxA, {
        resourceScope: 'repo:alpha',
        paths: ['src/billing'],
        ttlMs: 60_000,
      });
      assert.equal(acqA.ok, true);
      const acqB = await blackboard.acquireLease(leaseCtxB, {
        resourceScope: 'repo:beta',
        paths: ['src/ledger'],
        ttlMs: 60_000,
      });
      assert.equal(acqB.ok, true);

      const allLeases = await reqJson(url, 'GET', '/blackboard/leases', opToken);
      assert.equal(allLeases.status, 200);
      assert.equal((allLeases.body.leases as unknown[]).length, 2);

      const scopeLeases = await reqJson(url, 'GET', '/blackboard/leases?resourceScope=repo:alpha', opToken);
      assert.equal(scopeLeases.status, 200);
      assert.equal((scopeLeases.body.leases as { id: string; resourceScope: string }[]).length, 1);
      assert.equal((scopeLeases.body.leases as { id: string; resourceScope: string }[])[0]?.resourceScope, 'repo:alpha');

      const taskLeases = await reqJson(
        url,
        'GET',
        `/blackboard/leases?holderTaskId=${encodeURIComponent(taskId)}&limit=1`,
        opToken
      );
      assert.equal(taskLeases.status, 200);
      assert.equal((taskLeases.body.leases as { holderTaskId?: string }[]).length, 1);
      assert.equal((taskLeases.body.leases as { holderTaskId?: string }[])[0]?.holderTaskId, taskId);

      const badLimit = await reqJson(url, 'GET', '/blackboard/leases?limit=0', opToken);
      assert.equal(badLimit.status, 400);
      assert.equal(badLimit.body.error, 'INVALID_URL');

      // 5. Blackboard frozen contracts & shared discovery notes routes (operator/approver GET, client 403)
      await blackboard.publishContract(leaseCtxA, {
        resourceScope: 'repo:alpha',
        contractKey: 'billing-api',
        boundPaths: ['src/billing'],
        summary: 'Billing contract v1',
        schemaOrSignature: { charge: '(amount) => { ok }' },
        freeze: true,
      });
      await blackboard.putNote(leaseCtxA, {
        resourceScope: 'repo:alpha',
        key: 'sym-map',
        kind: 'symbol_map',
        data: { exports: ['charge'] },
      });

      assert.equal((await reqJson(url, 'GET', '/blackboard/contracts', clientToken)).status, 403);
      assert.equal((await reqJson(url, 'GET', '/blackboard/notes', clientToken)).status, 403);

      const listedContracts = await reqJson(
        url,
        'GET',
        '/blackboard/contracts?resourceScope=repo:alpha&frozenOnly=true',
        apprToken
      );
      assert.equal(listedContracts.status, 200);
      assert.equal((listedContracts.body.contracts as { contractKey: string }[]).length, 1);
      assert.equal((listedContracts.body.contracts as { contractKey: string }[])[0]?.contractKey, 'billing-api');

      const listedNotes = await reqJson(
        url,
        'GET',
        '/blackboard/notes?resourceScope=repo:alpha&kind=symbol_map',
        apprToken
      );
      assert.equal(listedNotes.status, 200);
      assert.equal((listedNotes.body.notes as { key: string }[]).length, 1);
      assert.equal((listedNotes.body.notes as { key: string }[])[0]?.key, 'sym-map');
    } finally {
      await handle.close();
      await booted.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports POST /tasks acceptanceCriteria & privileged scopeId, POST /tasks/:id/cancel ownership/RBAC/409, and POST /plans continueOnStepFailure & 400 step-ref errors', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-srv-cancel-plans-'));
    writeFileSync(
      join(dir, 'workspace.json'),
      JSON.stringify({
        name: 'cancel-plans-ws',
        level: 'draft',
        profile: 'test',
        kits: [
          '@neusym/kit-tenancy@0.1.0',
          '@neusym/kit-secrets@0.1.0',
          '@neusym/kit-injection-guard@0.1.0',
          '@neusym/kit-budget@0.1.0',
          '@neusym/kit-tasks@0.1.0',
          '@neusym/kit-intake@0.1.0',
          '@neusym/kit-goals@0.1.0',
          '@neusym/kit-artifacts@0.1.0',
          '@neusym/kit-validators@0.1.0',
          '@neusym/kit-completion-gate@0.1.0',
          '@neusym/kit-scheduler@0.1.0',
          '@neusym/kit-planner@0.1.0',
          '@neusym/kit-tool-gateway@0.1.0',
          '@neusym/kit-harness@0.1.0',
        ],
        grants: { systemStore: ['tenancy'], contextIssuer: ['scheduler'] },
        kitConfigs: {
          'completion-gate': { requireEvidenceArtifacts: false },
        },
      })
    );
    const booted = await openServerWorkspace(dir, {
      fallbackRoot: repoRoot,
      env: {},
      runtimeOverrides: { model: { turns: [{ text: 'Completed reply.' }] } },
    });
    const opToken = 'tok-op';
    const clientAToken = 'tok-client-a';
    const clientBToken = 'tok-client-b';
    const handle = createOperatorServer({
      kernel: booted.kernel,
      tokens: {
        [opToken]: { tenantId: 't1', actorId: 'ops-1', roles: ['operator'] },
        [clientAToken]: { tenantId: 't1', actorId: 'client-a', roles: ['client'] },
        [clientBToken]: { tenantId: 't1', actorId: 'client-b', roles: ['client'] },
      },
    });
    const { url } = await handle.listen();
    try {
      // 1. POST /tasks: custom scopeId is privileged-only; operator can pass both scopeId & acceptanceCriteria.
      const clientScopeDenied = await reqJson(url, 'POST', '/tasks', clientAToken, {
        prompt: 'Unauthorized scope override',
        scopeId: 'scope-custom',
      });
      assert.equal(clientScopeDenied.status, 403);

      const criteria = [{ id: 'c-1', description: 'Must confirm filing', requiredEvidenceFields: [{ path: 'passed', equals: true }] }];
      const opTaskRes = await reqJson(url, 'POST', '/tasks', opToken, {
        prompt: 'Prepare compliance filing',
        scopeId: 'scope-legal-q4',
        acceptanceCriteria: criteria,
      });
      assert.equal(opTaskRes.status, 201);
      const opTask = opTaskRes.body.task as { id: string; scopeId?: string; acceptanceCriteria?: unknown[] };
      assert.equal(opTask.scopeId, 'scope-legal-q4');
      assert.deepEqual(opTask.acceptanceCriteria, criteria);

      // 2. POST /tasks/:id/cancel: owner client allowed, foreign client 403, terminal 409, operator allowed on any task.
      const clientATaskRes = await reqJson(url, 'POST', '/tasks', clientAToken, { prompt: 'Client A queued task' });
      assert.equal(clientATaskRes.status, 201);
      const clientATaskId = (clientATaskRes.body.task as { id: string }).id;

      const foreignCancel = await reqJson(url, 'POST', `/tasks/${clientATaskId}/cancel`, clientBToken, { reason: 'hijack' });
      assert.equal(foreignCancel.status, 403);

      const ownerCancel = await reqJson(url, 'POST', `/tasks/${clientATaskId}/cancel`, clientAToken, {
        reason: 'User withdrew request',
      });
      assert.equal(ownerCancel.status, 200);
      assert.equal((ownerCancel.body.task as { status: string; haltCode?: string }).status, 'halted');
      assert.equal((ownerCancel.body.task as { haltCode?: string }).haltCode, 'TASK_CANCELLED');

      const repeatCancel = await reqJson(url, 'POST', `/tasks/${clientATaskId}/cancel`, clientAToken, {});
      assert.equal(repeatCancel.status, 409);
      assert.equal(repeatCancel.body.error, 'TASK_ALREADY_TERMINAL');

      const opCancel = await reqJson(url, 'POST', `/tasks/${opTask.id}/cancel`, opToken, { reason: 'Ops stopped it' });
      assert.equal(opCancel.status, 200);
      assert.equal((opCancel.body.task as { status: string }).status, 'halted');

      // 2b. GET /tasks: operator filters & pagination, client actor-scoping, and 400 validation.
      const opTasksAll = await reqJson(url, 'GET', '/tasks?status=halted&limit=1', opToken);
      assert.equal(opTasksAll.status, 200);
      const firstPage = opTasksAll.body.tasks as Array<{ id: string }>;
      assert.equal(firstPage.length, 1);
      const opTasksNext = await reqJson(
        url,
        'GET',
        `/tasks?status=halted&limit=1&afterId=${encodeURIComponent(firstPage[0]!.id)}`,
        opToken
      );
      assert.equal(opTasksNext.status, 200);
      assert.equal((opTasksNext.body.tasks as Array<{ id: string }>).length, 1);

      const clientAList = await reqJson(url, 'GET', '/tasks', clientAToken);
      assert.equal(clientAList.status, 200);
      assert.deepEqual((clientAList.body.tasks as Array<{ id: string }>).map((t) => t.id), [clientATaskId]);
      const clientBList = await reqJson(url, 'GET', '/tasks', clientBToken);
      assert.equal(clientBList.status, 200);
      assert.equal((clientBList.body.tasks as unknown[]).length, 0);
      assert.equal((await reqJson(url, 'GET', '/tasks?actorId=client-a', clientBToken)).status, 403);
      assert.equal((await reqJson(url, 'GET', '/tasks?status=bogus', opToken)).status, 400);
      assert.equal((await reqJson(url, 'GET', '/tasks?limit=0', opToken)).status, 400);

      const missingCancel = await reqJson(url, 'POST', '/tasks/no-such-task/cancel', opToken, {});
      assert.equal(missingCancel.status, 404);
      assert.equal(missingCancel.body.error, 'TASK_NOT_FOUND');

      // 3. POST /plans: continueOnStepFailure + 400 error mapping for INVALID_STEP_REFERENCE & INVALID_STEP_RETRY.
      const goalRes = await reqJson(url, 'POST', '/goals', opToken, {
        title: 'Quarterly filing batch',
        kind: 'finite',
        requireEvidence: false,
        labels: { batch: 'q4' },
      });
      assert.equal(goalRes.status, 201);
      const goalId = (goalRes.body.goal as { id: string }).id;
      assert.deepEqual((goalRes.body.goal as { labels?: unknown }).labels, { batch: 'q4' });
      const badLabels = await reqJson(url, 'POST', '/goals', opToken, { title: 'Bad', labels: { batch: 'has space' } });
      assert.deepEqual([badLabels.status, badLabels.body.error], [400, 'INVALID_GOAL']);
      const byLabel = await reqJson(url, 'GET', '/goals?label=batch=q4', opToken);
      assert.deepEqual((byLabel.body.goals as { id: string }[]).map((g) => g.id), [goalId]);
      assert.deepEqual((await reqJson(url, 'GET', '/goals?label=batch=q1', opToken)).body.goals, []);

      const badRef = await reqJson(url, 'POST', '/plans', opToken, {
        goalId,
        steps: [
          { id: 's1', title: 'S1', prompt: 'p1', dependsOn: [] },
          { id: 's2', title: 'S2', prompt: 'p2', dependsOn: [], procedureInput: { ref: { $fromStep: 's1', select: 'taskId' } } },
        ],
      });
      assert.equal(badRef.status, 400);
      assert.equal(badRef.body.error, 'INVALID_STEP_REFERENCE');

      const badRetry = await reqJson(url, 'POST', '/plans', opToken, {
        goalId,
        steps: [{ id: 's1', title: 'S1', prompt: 'p1', retry: { maxAttempts: 1 } }],
      });
      assert.equal(badRetry.status, 400);
      assert.equal(badRetry.body.error, 'INVALID_STEP_RETRY');

      const badPriority = await reqJson(url, 'POST', '/plans', opToken, { goalId, priority: 500, steps: [{ id: 's1', title: 'S1', prompt: 'p1' }] });
      assert.deepEqual([badPriority.status, badPriority.body.error], [400, 'INVALID_PLAN']);
      const goodPlan = await reqJson(url, 'POST', '/plans', opToken, {
        goalId,
        continueOnStepFailure: true,
        priority: 75,
        urgency: 'high',
        steps: [{ id: 's1', title: 'S1', prompt: 'p1' }],
      });
      assert.equal(goodPlan.status, 201);
      assert.equal((goodPlan.body.plan as { continueOnStepFailure?: boolean }).continueOnStepFailure, true);
      assert.deepEqual(
        [(goodPlan.body.plan as { priority?: number }).priority, (goodPlan.body.plan as { urgency?: string }).urgency],
        [75, 'high']
      );
    } finally {
      await handle.close();
      await booted.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('serves closed-policy routes for working-state, convergence, reviews, reversibility, and constraints with role checks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-server-waves-'));
    writeFileSync(
      join(dir, 'workspace.json'),
      JSON.stringify({
        level: 'execute',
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
          '@neusym/kit-observability@0.1.0',
          '@neusym/kit-goals@0.1.0',
          '@neusym/kit-artifacts@0.1.0',
          '@neusym/kit-validators@0.1.0',
          '@neusym/kit-completion-gate@0.1.0',
          '@neusym/kit-action-gate@0.1.0',
          '@neusym/kit-operation-journal@0.1.0',
          '@neusym/kit-audit-ledger@0.1.0',
          '@neusym/kit-working-state@0.1.0',
          '@neusym/kit-convergence@0.1.0',
          '@neusym/kit-independent-review@0.1.0',
          '@neusym/kit-reversibility-gate@0.1.0',
          '@neusym/kit-constraints@0.1.0',
        ],
        grants: { systemStore: ['tenancy'] },
      })
    );
    const booted = await openServerWorkspace(dir, {
      fallbackRoot: repoRoot,
      env: {},
      runtimeOverrides: { model: { turns: [] } },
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
      // Role checks: client is forbidden from operator/approver routes
      for (const path of ['/working-states/s1', '/convergence/s1', '/reviews', '/reversibility/policies', '/constraints']) {
        const denied = await reqJson(url, 'GET', path, clientToken);
        assert.equal(denied.status, 403, `expected 403 for client on ${path}`);
        assert.equal(denied.body.error, 'FORBIDDEN');
      }

      // working-state round trip
      const wsUpd = await reqJson(url, 'POST', '/working-states/scope-1', opToken, {
        setFrame: true,
        goalSummary: 'Keep changes scoped',
        fence: ['src/billing/'],
      });
      assert.equal(wsUpd.status, 200);
      const wsGet = await reqJson(url, 'GET', '/working-states/scope-1', opToken);
      assert.equal(wsGet.status, 200);
      assert.equal((wsGet.body.workingState as { operatorGoalSummary?: string }).operatorGoalSummary, 'Keep changes scoped');

      // convergence 404 when empty
      const convMissing = await reqJson(url, 'GET', '/convergence/scope-1', opToken);
      assert.equal(convMissing.status, 404);
      assert.equal(convMissing.body.error, 'CONVERGENCE_NOT_FOUND');

      // reviews request + get + list
      const revReq = await reqJson(url, 'POST', '/reviews', opToken, {
        subjectKind: 'task',
        subjectId: 'task-1',
        reviewerCount: 1,
      });
      assert.equal(revReq.status, 201);
      const revId = (revReq.body.review as { id: string }).id;
      const revGet = await reqJson(url, 'GET', `/reviews/${revId}`, opToken);
      assert.equal(revGet.status, 200);
      const revList = await reqJson(url, 'GET', '/reviews', opToken);
      assert.equal(revList.status, 200);
      assert.equal((revList.body.reviews as unknown[]).length, 1);

      // reversibility policy upsert + list
      const polRes = await reqJson(url, 'POST', '/reversibility/policies', opToken, {
        name: 'default',
        rules: [{ id: 'r1', tier: 'no_undo', toolNames: ['wire_transfer'] }],
      });
      assert.equal(polRes.status, 201);
      const polList = await reqJson(url, 'GET', '/reversibility/policies?activeOnly=true', opToken);
      assert.equal(polList.status, 200);
      assert.equal((polList.body.policies as unknown[]).length, 1);

      // constraints register + activate + list
      const cReg = await reqJson(url, 'POST', '/constraints', opToken, {
        name: 'core',
        entries: [{ id: 'c1', kind: 'never', rule: 'Never skip validation.' }],
      });
      assert.equal(cReg.status, 201);
      const versionId = (cReg.body.constraintSet as { id: string }).id;
      const cAct = await reqJson(url, 'POST', '/constraints/activate', opToken, {
        constraintSetVersionId: versionId,
      });
      assert.equal(cAct.status, 200);
      const cList = await reqJson(url, 'GET', '/constraints?name=core', opToken);
      assert.equal(cList.status, 200);
      assert.equal((cList.body.active as { constraintSetVersionId: string }).constraintSetVersionId, versionId);
    } finally {
      await handle.close();
      await booted.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it(
    'serves saga@1 routes (GET /sagas, GET /sagas/:id, POST /sagas/:id/compensate) with role enforcement',
    { skip: !hasSagaKit && 'EE saga kit not present in OSS checkout' },
    async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-server-sagas-'));
    writeFileSync(
      join(dir, 'workspace.json'),
      JSON.stringify({
        level: 'commit',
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
          '@neusym/kit-goals@0.1.0',
          '@neusym/kit-artifacts@0.1.0',
          '@neusym/kit-validators@0.1.0',
          '@neusym/kit-completion-gate@0.1.0',
          '@neusym/kit-action-gate@0.1.0',
          '@neusym/kit-operation-journal@0.1.0',
          '@neusym/kit-audit-ledger@0.1.0',
          '@neusym/kit-approvals@0.1.0',
          '@neusym/kit-saga@0.1.0',
        ],
        grants: { systemStore: ['tenancy'] },
        kitConfigs: { 'action-gate': { standingSealMode: 'off' } },
      })
    );
    const booted = await openServerWorkspace(dir, { fallbackRoot: repoRoot, env: {} });
    const opToken = 'tok-op';
    const clientToken = 'tok-client';
    const handle = createOperatorServer({
      kernel: booted.kernel,
      tokens: {
        [opToken]: { tenantId: 't1', actorId: 'ops-1', roles: ['operator'] },
        [clientToken]: { tenantId: 't1', actorId: 'user-1', roles: ['client'] },
      },
    });
    const { url } = await handle.listen();
    try {
      const denied = await reqJson(url, 'GET', '/sagas', clientToken);
      assert.equal(denied.status, 403);

      const sagaPort = booted.kernel.requirePort<{
        beginSaga(ctx: unknown, input: { sagaKey: string }): Promise<{ id: string }>;
      }>('saga@1');
      const created = await sagaPort.beginSaga(booted.kernel.createContext({ tenantId: 't1', actorId: 'ops-1' }), {
        sagaKey: 'srv-saga-1',
      });

      const listRes = await reqJson(url, 'GET', '/sagas', opToken);
      assert.equal(listRes.status, 200);
      assert.equal((listRes.body.sagas as unknown[]).length, 1);

      const getRes = await reqJson(url, 'GET', `/sagas/${created.id}`, opToken);
      assert.equal(getRes.status, 200);
      assert.equal((getRes.body.saga as { id: string }).id, created.id);

      const compRes = await reqJson(url, 'POST', `/sagas/${created.id}/compensate`, opToken, { reason: 'operator abort' });
      assert.equal(compRes.status, 200);
      assert.equal((compRes.body.saga as { status: string }).status, 'compensated');
    } finally {
      await handle.close();
      await booted.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it(
    'serves A2A v1.0 routes (GET /.well-known/agent-card.json + POST /a2a/v1/rpc message/send, tasks/get, tasks/cancel)',
    { skip: !hasA2aBridgeKit && 'EE a2a-bridge kit not present in OSS checkout' },
    async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-server-a2a-'));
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
          '@neusym/kit-a2a-bridge@0.1.0',
        ],
        grants: { systemStore: ['tenancy'] },
        kitConfigs: {
          'a2a-bridge': {
            allowInbound: true,
            agentCard: {
              name: 'Neusym A2A Server',
              url: '/a2a/v1/rpc',
              version: '1.0.0',
              skills: [{ id: 'triage', name: 'Triage' }],
            },
          },
        },
      })
    );
    const booted = await openServerWorkspace(dir, {
      fallbackRoot: repoRoot,
      env: {},
      runtimeOverrides: { model: { turns: [] } },
    });
    const bearer = 'tok-a2a-op';
    const clientToken = 'tok-a2a-client';
    const handle = createOperatorServer({
      kernel: booted.kernel,
      tokens: {
        [bearer]: { tenantId: 't1', actorId: 'remote-peer-1', roles: ['operator'] },
        [clientToken]: { tenantId: 't1', actorId: 'unprivileged-client', roles: ['client'] },
      },
    });
    const { url } = await handle.listen();
    try {
      // Agent Card requires Bearer auth by default and rejects unprivileged client role
      const unauthCard = await fetch(`${url}/.well-known/agent-card.json`);
      assert.equal(unauthCard.status, 401);
      const clientDenied = await reqJson(url, 'GET', '/.well-known/agent-card.json', clientToken);
      assert.equal(clientDenied.status, 403);

      const cardRes = await reqJson(url, 'GET', '/.well-known/agent-card.json', bearer);
      assert.equal(cardRes.status, 200);
      assert.equal(cardRes.body.protocolVersion, '1.0');
      assert.equal(cardRes.body.name, 'Neusym A2A Server');

      // message/send admits inbound task idempotently
      const sendRes = await reqJson(url, 'POST', '/a2a/v1/rpc', bearer, {
        jsonrpc: '2.0',
        id: 1,
        method: 'message/send',
        params: {
          id: 'ext-srv-1',
          contextId: 'ctx-srv-1',
          message: { role: 'user', parts: [{ kind: 'text', text: 'Inspect remote payload' }] },
        },
      });
      assert.equal(sendRes.status, 200);
      assert.equal((sendRes.body.result as { id: string }).id, 'ext-srv-1');
      assert.equal((sendRes.body.result as { status: { state: string } }).status.state, 'submitted');

      // tasks/get reads status
      const getRes = await reqJson(url, 'POST', '/a2a/v1/rpc', bearer, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tasks/get',
        params: { id: 'ext-srv-1' },
      });
      assert.equal(getRes.status, 200);
      assert.equal((getRes.body.result as { id: string }).id, 'ext-srv-1');

      // tasks/cancel cancels task
      const cancelRes = await reqJson(url, 'POST', '/a2a/v1/rpc', bearer, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tasks/cancel',
        params: { id: 'ext-srv-1' },
      });
      assert.equal(cancelRes.status, 200);
      assert.equal((cancelRes.body.result as { status: { state: string } }).status.state, 'canceled');
    } finally {
      await handle.close();
      await booted.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
