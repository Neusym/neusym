import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer, type Server as NetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { DELEGATION_PORT, type DelegationPort } from '@neusym/contract-delegation';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { createOperatorServer, openServerWorkspace, runServerWorkerTick } from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');
const hasModelRouter = existsSync(join(repoRoot, 'kits/model/model-router/src'));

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

describe('@neusym/server F6.2 & F6.4 control-plane routes and host relay socket pattern', () => {
  it('serves grants, seals, scopes, budget attempts, plans, delegations, and versioned targets with RBAC enforcement', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-srv-f62-'));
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
          '@neusym/kit-goals@0.1.0',
          '@neusym/kit-artifacts@0.1.0',
          '@neusym/kit-validators@0.1.0',
          '@neusym/kit-completion-gate@0.1.0',
          '@neusym/kit-scheduler@0.1.0',
          '@neusym/kit-planner@0.1.0',
          '@neusym/kit-delegation@0.1.0',
          '@neusym/kit-tool-gateway@0.1.0',
          '@neusym/kit-harness@0.1.0',
          '@neusym/kit-skills@0.1.0',
          '@neusym/kit-rules@0.1.0',
          ...(hasModelRouter ? ['@neusym/kit-model-router@0.1.0'] : []),
          '@neusym/kit-action-gate@0.1.0',
          '@neusym/kit-operation-journal@0.1.0',
          '@neusym/kit-audit-ledger@0.1.0',
        ],
        grants: { systemStore: ['tenancy'], contextIssuer: ['scheduler'] },
        kitConfigs: {
          tasks: { allowedCreateRoles: ['default', 'verifier'] },
          'action-gate': { standingSealMode: 'enforce' },
        },
      })
    );

    const booted = await openServerWorkspace(dir, { fallbackRoot: repoRoot, env: {} });
    const opToken = 'tok-op';
    const apprToken = 'tok-appr';
    const clientToken = 'tok-client';
    const plansReaderToken = 'tok-plans-reader';
    const handle = createOperatorServer({
      kernel: booted.kernel,
      tokens: {
        [opToken]: { tenantId: 't1', actorId: 'ops-1', roles: ['operator'] },
        [apprToken]: { tenantId: 't1', actorId: 'appr-1', roles: ['approver'] },
        [clientToken]: { tenantId: 't1', actorId: 'client-1', roles: ['client'] },
        [plansReaderToken]: { tenantId: 't1', actorId: 'ops-reader', roles: ['operator'], permissions: ['plans:read'] },
      },
    });
    const { url } = await handle.listen();

    try {
      // 1. Grants & standing seals
      assert.equal((await reqJson(url, 'GET', '/grants', clientToken)).status, 403);
      assert.equal((await reqJson(url, 'POST', '/grants', apprToken, { tools: ['x.run'] })).status, 403);

      const grantIssued = await reqJson(url, 'POST', '/grants', opToken, {
        id: 'g-1',
        tools: ['ops.write'],
        effects: ['execute'],
        maxUses: 3,
      });
      assert.equal(grantIssued.status, 201);
      assert.equal((grantIssued.body.grant as { id: string }).id, 'g-1');

      const badSeal = await reqJson(url, 'POST', '/grants/standing-seals', opToken, {
        id: 'seal-commit',
        workKind: 'ops',
        tools: ['ops.commit'],
        effects: ['commit'],
      });
      assert.equal(badSeal.status, 400);
      assert.equal(badSeal.body.error, 'STANDING_SEAL_COMMIT_FORBIDDEN');

      const sealIssued = await reqJson(url, 'POST', '/grants/standing-seals', opToken, {
        id: 'seal-1',
        workKind: 'nightly-sync',
        tools: ['ops.sync'],
        effects: ['execute'],
      });
      assert.equal(sealIssued.status, 201);

      const listedGrants = await reqJson(url, 'GET', '/grants?includeSeals=true', apprToken);
      assert.equal(listedGrants.status, 200);
      assert.equal((listedGrants.body.grants as unknown[]).length, 1);
      assert.equal((listedGrants.body.standingSeals as unknown[]).length, 1);

      const spentGrants = await reqJson(url, 'GET', '/grants?status=spent', apprToken);
      assert.equal(spentGrants.status, 200);
      assert.deepEqual(spentGrants.body.grants, []);
      const expiredGrants = await reqJson(url, 'GET', '/grants?status=expired', apprToken);
      assert.equal(expiredGrants.status, 200);
      assert.deepEqual(expiredGrants.body.grants, []);
      assert.equal((await reqJson(url, 'GET', '/grants?status=bogus', apprToken)).status, 400);

      const grantRevoked = await reqJson(url, 'POST', '/grants/g-1/revoke', opToken, { reason: 'done' });
      assert.equal(grantRevoked.status, 200);
      assert.equal((grantRevoked.body.grant as { status: string }).status, 'revoked');

      const sealRevoked = await reqJson(url, 'POST', '/grants/standing-seals/seal-1/revoke', opToken);
      assert.equal(sealRevoked.status, 200);
      assert.equal((sealRevoked.body.standingSeal as { active: boolean }).active, false);

      assert.equal((await reqJson(url, 'POST', '/grants/missing-g/revoke', opToken)).status, 404);
      assert.equal((await reqJson(url, 'POST', '/grants/standing-seals/missing-s/revoke', opToken)).status, 404);

      // 2. Actor scopes
      assert.equal((await reqJson(url, 'GET', '/scopes?actorId=hook-1', apprToken)).status, 403);
      const scopeGranted = await reqJson(url, 'POST', '/scopes', opToken, {
        id: 'sc-1',
        actorId: 'hook-1',
        allowedProducers: ['webhook-a'],
      });
      assert.equal(scopeGranted.status, 201);
      const scopesListed = await reqJson(url, 'GET', '/scopes?actorId=hook-1', opToken);
      assert.equal(scopesListed.status, 200);
      assert.equal((scopesListed.body.scopes as { id: string; revoked: boolean }[])[0]?.revoked, false);

      const scopeRevoked = await reqJson(url, 'POST', '/scopes/sc-1/revoke', opToken);
      assert.equal(scopeRevoked.status, 200);
      const scopesAfter = await reqJson(url, 'GET', '/scopes?actorId=hook-1', opToken);
      assert.equal((scopesAfter.body.scopes as { revoked: boolean }[])[0]?.revoked, true);

      // 3. Budget scopes & external-proxy attempt billing
      assert.equal((await reqJson(url, 'POST', '/budget/scopes/sc-proxy', clientToken, { maxTokens: 500 })).status, 403);
      const setBudget = await reqJson(url, 'POST', '/budget/scopes/sc-proxy', opToken, {
        maxTokens: 1000,
        maxCostUsd: 2.0,
      });
      assert.equal(setBudget.status, 200);

      const res1 = await reqJson(url, 'POST', '/budget/attempts/reserve', opToken, {
        scopeId: 'sc-proxy',
        attemptId: 'att-1',
        maxTokens: 600,
        maxCostUsd: 0.5,
      });
      assert.equal(res1.status, 200);
      assert.equal(res1.body.ok, true);

      // Concurrent attempt exceeding remaining tokens returns 409 TOKENS_RESERVED
      const resConflict = await reqJson(url, 'POST', '/budget/attempts/reserve', opToken, {
        scopeId: 'sc-proxy',
        attemptId: 'att-2',
        maxTokens: 600,
        maxCostUsd: 0.5,
      });
      assert.equal(resConflict.status, 409);
      assert.equal(resConflict.body.code, 'TOKENS_RESERVED');

      const settled = await reqJson(url, 'POST', '/budget/attempts/att-1/settle', opToken, {
        scopeId: 'sc-proxy',
        inputTokens: 200,
        outputTokens: 100,
        costUsd: 0.15,
      });
      assert.equal(settled.status, 200);
      assert.equal((settled.body.ledger as { usedTokens: number }).usedTokens, 300);

      // A cost-limited scope refuses an unpriced reservation (closed 409 code), never meters it as free.
      const unpriced = await reqJson(url, 'POST', '/budget/attempts/reserve', opToken, {
        scopeId: 'sc-proxy',
        attemptId: 'att-unpriced',
        maxTokens: 100,
      });
      assert.equal(unpriced.status, 409);
      assert.equal(unpriced.body.error, 'BUDGET_COST_UNPRICED');

      // Uncertain + release lifecycle on subsequent attempts
      const res3 = await reqJson(url, 'POST', '/budget/attempts/reserve', opToken, {
        scopeId: 'sc-proxy',
        attemptId: 'att-3',
        maxTokens: 100,
        maxCostUsd: 0.05,
      });
      assert.equal(res3.status, 200);
      const unc = await reqJson(url, 'POST', '/budget/attempts/att-3/uncertain', opToken, {
        scopeId: 'sc-proxy',
        reason: 'upstream socket reset',
      });
      assert.equal(unc.status, 200);
      assert.equal(unc.body.state, 'uncertain');
      const uncUnknown = await reqJson(url, 'POST', '/budget/attempts/att-never/uncertain', opToken, {
        scopeId: 'sc-proxy',
        reason: 'no such attempt',
      });
      assert.equal(uncUnknown.status, 404);
      assert.equal(uncUnknown.body.error, 'ATTEMPT_NOT_FOUND');

      const res4 = await reqJson(url, 'POST', '/budget/attempts/reserve', opToken, {
        scopeId: 'sc-proxy',
        attemptId: 'att-4',
        maxTokens: 100,
        maxCostUsd: 0.05,
      });
      assert.equal(res4.status, 200);
      const rel = await reqJson(url, 'POST', '/budget/attempts/att-4/release', opToken, {
        scopeId: 'sc-proxy',
      });
      assert.equal(rel.status, 200);
      assert.equal(rel.body.released, true);
      // A relay retrying a release gets an idempotent answer; an unknown scope is a 404.
      const relAgain = await reqJson(url, 'POST', '/budget/attempts/att-4/release', opToken, { scopeId: 'sc-proxy' });
      assert.equal(relAgain.status, 200);
      assert.equal(relAgain.body.released, false);
      const relNoScope = await reqJson(url, 'POST', '/budget/attempts/att-4/release', opToken, { scopeId: 'sc-missing' });
      assert.equal(relNoScope.status, 404);
      assert.equal(relNoScope.body.error, 'BUDGET_SCOPE_NOT_FOUND');

      // setScopeBudget replaces every limit: an empty or misspelled body would leave the scope unlimited.
      const emptyBudget = await reqJson(url, 'POST', '/budget/scopes/sc-proxy', opToken, {});
      assert.equal(emptyBudget.status, 400);
      const typoBudget = await reqJson(url, 'POST', '/budget/scopes/sc-proxy', opToken, { maxCost: 1 });
      assert.equal(typoBudget.status, 400);
      assert.match(String(typoBudget.body.message), /maxCost/);

      // 4. Planner routes (including operator-supplied step procedureInput)
      const goalCreated = await reqJson(url, 'POST', '/goals', opToken, {
        title: 'Execute verification DAG',
        kind: 'finite',
        requireEvidence: false,
      });
      const goalId = (goalCreated.body.goal as { id: string }).id;

      const planCreated = await reqJson(url, 'POST', '/plans', opToken, {
        goalId,
        steps: [
          {
            id: 'verify-step',
            title: 'Verify archive',
            prompt: 'Run verification',
            workerRole: 'verifier',
            procedureInput: { archiveArtifactId: 'art_123' },
          },
        ],
      });
      assert.equal(planCreated.status, 201);
      const plan = planCreated.body.plan as { id: string; activeTaskId: string };

      const tasks = booted.kernel.requirePort<TasksPort>(TASKS_PORT);
      const stepTask = await tasks.getTask(
        booted.kernel.createContext({ tenantId: 't1', actorId: 'ops-1' }),
        plan.activeTaskId
      );
      assert.deepEqual(stepTask?.procedureInput, { archiveArtifactId: 'art_123' });

      // Kit refusals reach the client as their own codes, never as a 500.
      const dupPlan = await reqJson(url, 'POST', '/plans', opToken, { goalId, steps: [{ id: 'x', title: 'X', prompt: 'X' }] });
      assert.equal(dupPlan.status, 409);
      assert.equal(dupPlan.body.error, 'PLAN_ALREADY_EXISTS');
      const longStep = await reqJson(url, 'POST', '/plans', opToken, {
        goalId,
        steps: [{ id: 'big', title: 'Big', prompt: 'p'.repeat(200_000) }],
      });
      assert.equal(longStep.status, 400);
      assert.match(String(longStep.body.message), /Plan step prompt exceeds/);

      assert.equal((await reqJson(url, 'GET', `/plans?goalId=${goalId}`, apprToken)).status, 200);
      assert.equal((await reqJson(url, 'GET', `/plans/${plan.id}`, apprToken)).status, 200);
      // An operator token scoped to reading plans reads them, but cannot change a plan's status.
      assert.equal((await reqJson(url, 'GET', `/plans/${plan.id}`, plansReaderToken)).status, 200);
      const readerPause = await reqJson(url, 'POST', `/plans/${plan.id}/status`, plansReaderToken, { status: 'cancelled' });
      assert.equal(readerPause.status, 403);
      assert.equal(readerPause.body.error, 'INSUFFICIENT_PERMISSIONS');
      assert.match(String(readerPause.body.message), /plans:status/);
      const pausedPlan = await reqJson(url, 'POST', `/plans/${plan.id}/status`, opToken, { status: 'paused' });
      assert.equal(pausedPlan.status, 200);
      assert.equal((pausedPlan.body.plan as { status: string }).status, 'paused');

      const badRevise = await reqJson(url, 'POST', `/plans/${plan.id}/revise`, opToken, { maxSubtasks: 12 });
      assert.equal(badRevise.status, 400);
      const revisedPlan = await reqJson(url, 'POST', `/plans/${plan.id}/revise`, opToken, {
        steps: [
          {
            id: 'verify-step',
            title: 'Verify archive (revised)',
            prompt: 'Run verification again',
            workerRole: 'verifier',
            procedureInput: { archiveArtifactId: 'art_456' },
          },
        ],
      });
      assert.equal(revisedPlan.status, 200);
      const revisedSteps = (revisedPlan.body.plan as { steps: { procedureInput?: unknown }[] }).steps;
      assert.deepEqual(revisedSteps[0]?.procedureInput, { archiveArtifactId: 'art_456' });

      // 5. Delegation batches & disputes
      const parentCreated = await reqJson(url, 'POST', '/tasks', opToken, { prompt: 'Parent coordinator' });
      const parentTaskId = (parentCreated.body.task as { id: string }).id;

      // standingSealMode "enforce": delegation needs an active seal (seal-1 was revoked above).
      const noSealBatch = await reqJson(url, 'POST', '/delegations/batches', opToken, {
        parentTaskId,
        batchKey: 'batch-0',
        items: [{ prompt: 'Subtask Z', workerRole: 'verifier' }],
      });
      assert.equal(noSealBatch.status, 403);
      assert.equal(noSealBatch.body.error, 'STANDING_SEAL_REQUIRED');
      assert.equal(
        (
          await reqJson(url, 'POST', '/grants/standing-seals', opToken, {
            id: 'seal-delegate',
            workKind: 'fan-out',
            tools: ['ops.sync'],
            effects: ['execute'],
          })
        ).status,
        201
      );

      const batchRes = await reqJson(url, 'POST', '/delegations/batches', opToken, {
        parentTaskId,
        batchKey: 'batch-1',
        items: [
          { prompt: 'Subtask A', workerRole: 'verifier', procedureInput: { shard: 1 } },
          { prompt: 'Subtask B', workerRole: 'verifier', procedureInput: { shard: 2 } },
        ],
      });
      assert.equal(batchRes.status, 201, JSON.stringify(batchRes.body));
      assert.equal((batchRes.body.delegations as unknown[]).length, 2);

      const delegList = await reqJson(url, 'GET', `/delegations?parentTaskId=${parentTaskId}`, opToken);
      assert.equal(delegList.status, 200);
      assert.equal((delegList.body.delegations as unknown[]).length, 2);

      const delegationPort = booted.kernel.requirePort<DelegationPort>(DELEGATION_PORT);
      const dispute = await delegationPort.raiseDispute(
        booted.kernel.createContext({ tenantId: 't1', actorId: 'ops-1' }),
        {
          taskId: parentTaskId,
          topic: 'Shard merge order',
          arbiterId: 'appr-1',
          positions: [
            { agentId: 'a1', proposal: 'Shard 1 first' },
            { agentId: 'a2', proposal: 'Shard 2 first' },
          ],
        }
      );
      const disputesListed = await reqJson(url, 'GET', '/delegations/disputes?status=open', opToken);
      assert.equal(disputesListed.status, 200);
      assert.equal((disputesListed.body.disputes as unknown[]).length, 1);

      const resolvedDispute = await reqJson(
        url,
        'POST',
        `/delegations/disputes/${dispute.id}/resolve`,
        apprToken,
        { decision: 'Shard 1 first', chosenAgentId: 'a1' }
      );
      assert.equal(resolvedDispute.status, 200);
      assert.equal((resolvedDispute.body.dispute as { status: string }).status, 'resolved');

      // 6. Versioned targets (/agent-defs, /skills, /rules, /model-routes)
      const regAgent = await reqJson(url, 'POST', '/agent-defs', opToken, {
        name: 'coordinator',
        instructions: 'Coordinate tasks safely.',
        activate: true,
      });
      assert.equal(regAgent.status, 201);
      const listAgents = await reqJson(url, 'GET', '/agent-defs?name=coordinator', apprToken);
      assert.equal(listAgents.status, 200);
      assert.equal((listAgents.body.agentDefs as unknown[]).length, 1);

      const regSkill = await reqJson(url, 'POST', '/skills', opToken, {
        name: 'triage-sop',
        workKind: 'triage',
        title: 'Triage SOP',
        instructions: 'Classify incoming event.',
        activate: true,
      });
      assert.equal(regSkill.status, 201);
      const badSkill = await reqJson(url, 'POST', '/skills', opToken, {
        name: 'bad name',
        workKind: 'triage',
        title: 'Bad',
        instructions: 'x',
      });
      assert.equal(badSkill.status, 400);
      assert.equal(badSkill.body.error, 'INVALID_SKILL');
      const listSkills = await reqJson(url, 'GET', '/skills?name=triage-sop', apprToken);
      assert.equal(listSkills.status, 200);
      assert.equal((listSkills.body.skills as unknown[]).length, 1);

      const regRule = await reqJson(url, 'POST', '/rules', opToken, {
        name: 'ops-guard',
        domain: 'ops',
        rules: [
          {
            id: 'r1',
            point: 'action.authorize',
            decision: 'require_approval',
            code: 'OPS_CHECK',
            reason: 'Check required.',
          },
        ],
        activate: true,
      });
      assert.equal(regRule.status, 201);
      const badRule = await reqJson(url, 'POST', '/rules', opToken, {
        name: 'ops-guard',
        domain: 'ops',
        rules: [{ id: 'r1', point: 'not.a.point', decision: 'deny', code: 'X', reason: 'x' }],
      });
      assert.equal(badRule.status, 400);
      assert.equal(badRule.body.error, 'INVALID_RULE_TABLE');
      const listRules = await reqJson(url, 'GET', '/rules?name=ops-guard', apprToken);
      assert.equal(listRules.status, 200);
      assert.equal((listRules.body.ruleTables as unknown[]).length, 1);

      if (hasModelRouter) {
        const regRoute = await reqJson(url, 'POST', '/model-routes', opToken, {
          name: 'default',
          candidates: ['openai/gpt-4o-mini'],
          activate: true,
        });
        assert.equal(regRoute.status, 201);
        const listRoutes = await reqJson(url, 'GET', '/model-routes?name=default', apprToken);
        assert.equal(listRoutes.status, 200);
        assert.equal((listRoutes.body.routeVersions as unknown[]).length, 1);
      }
    } finally {
      await handle.close();
      await booted.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('F6.4: wires host relaySocketProvider + onSessionClosed through openServerWorkspace and bills external proxy attempts over HTTP', async () => {
    // Use short tmp path so Unix domain socket paths stay well under macOS 104-byte sun_path limit.
    const root = mkdtempSync(join('/tmp', 'neusym-f64-'));
    const wsDir = join(root, 'ws');
    const baseDir = join(root, 'src');
    const sockDir = join(root, 's');
    mkdirSync(wsDir, { recursive: true });
    mkdirSync(baseDir, { recursive: true });
    mkdirSync(sockDir, { recursive: true });
    writeFileSync(join(baseDir, 'app.js'), 'module.exports = 1;\n', 'utf8');

    writeFileSync(
      join(wsDir, 'workspace.json'),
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
          '@neusym/kit-cli-executor@0.1.0',
          '@neusym/kit-worker-pool@0.1.0',
        ],
        grants: { systemStore: ['tenancy'], contextIssuer: ['worker-pool'] },
        bindingOverrides: {
          runner: {
            driver: '@neusym/driver-runner-docker',
            config: {
              network: 'none',
              sessionRootDir: join(root, 'sess'),
              allowedRelaySocketDirs: [sockDir],
              workspaces: { code: { baseDir } },
            },
          },
          'cli-harness': {
            driver: '@neusym/driver-cli-harness-scripted',
            config: {},
          },
        },
        kitConfigs: {
          tasks: { allowedCreateRoles: ['worker'] },
          'worker-pool': { allowedRoles: ['worker'] },
          'cli-executor': {
            billingMode: 'external-proxy',
            defaultSession: { workspace: 'code' },
          },
        },
      })
    );

    const activeSockets = new Map<
      string,
      {
        server: NetServer;
        socketPath: string;
        tenantId: string;
        runId?: string;
        taskId?: string;
        claimEpoch: number;
        budgetScopeId?: string;
      }
    >();
    const closedEvents: Array<{ sessionId: string; claimEpoch: number; reason: string; relaySocketPath?: string }> = [];
    const seenDockerArgs: string[][] = [];
    let controlPlaneUrl = '';
    const opToken = 'relay-op-tok';

    const booted = await openServerWorkspace(wsDir, {
      fallbackRoot: repoRoot,
      env: {},
      runtimeOverrides: {
        runner: {
          relaySocketProvider: async (ctx: {
            sessionId: string;
            tenantId: string;
            runId?: string;
            taskId?: string;
            claimEpoch: number;
            budgetScopeId?: string;
          }) => {
            const socketPath = join(sockDir, `${ctx.sessionId}.sock`);
            const netSrv = createNetServer();
            await new Promise<void>((res, rej) => {
              netSrv.once('error', rej);
              netSrv.listen(socketPath, () => res());
            });
            activeSockets.set(ctx.sessionId, {
              server: netSrv,
              socketPath,
              tenantId: ctx.tenantId,
              runId: ctx.runId,
              taskId: ctx.taskId,
              claimEpoch: ctx.claimEpoch,
              budgetScopeId: ctx.budgetScopeId,
            });
            return socketPath;
          },
          onSessionClosed: async (info: { sessionId: string; claimEpoch: number; reason: string; relaySocketPath?: string }) => {
            closedEvents.push(info);
            const entry = activeSockets.get(info.sessionId);
            if (entry) {
              activeSockets.delete(info.sessionId);
              await new Promise<void>((res) => entry.server.close(() => res()));
            }
          },
          execFn: async (dockerArgs: readonly string[]) => {
            seenDockerArgs.push([...dockerArgs]);
            return {
              exitCode: 0,
              stdout: 'ctr_f64_1\n',
              stderr: '',
              stdoutTruncated: false,
              stderrTruncated: false,
              timedOut: false,
            };
          },
        },
        'cli-harness': {
          defaultRun: async (req: { sessionId: string }) => {
            // Host Relay Proxy looks up identity strictly from the host-bound session socket (never container headers!)
            const bound = activeSockets.get(req.sessionId);
            assert.ok(bound, 'session relay socket must be active during cli-harness run');
            assert.ok(bound.budgetScopeId && bound.runId, 'relay socket context must carry host-bound runId & budgetScopeId');

            const resv = await reqJson(controlPlaneUrl, 'POST', '/budget/attempts/reserve', opToken, {
              scopeId: bound.budgetScopeId,
              attemptId: `att-${bound.runId}-1`,
              runId: bound.runId,
              claimEpoch: bound.claimEpoch,
              maxTokens: 500,
              maxCostUsd: 0.25,
            });
            assert.equal(resv.status, 200);

            const settled = await reqJson(
              controlPlaneUrl,
              'POST',
              `/budget/attempts/att-${bound.runId}-1/settle`,
              opToken,
              {
                scopeId: bound.budgetScopeId,
                inputTokens: 180,
                outputTokens: 60,
                costUsd: 0.05,
              }
            );
            assert.equal(settled.status, 200);

            return {
              result: { status: 'ok', output: 'Completed via host relay proxy', exitCode: 0 },
              events: [
                {
                  type: 'usage_observation',
                  inputTokens: 180,
                  outputTokens: 60,
                  costUsd: 0.05,
                  modelId: 'relay-model',
                },
              ],
            };
          },
        },
      },
    });

    const handle = createOperatorServer({
      kernel: booted.kernel,
      tokens: {
        [opToken]: { tenantId: 't1', actorId: 'relay-host', roles: ['operator'] },
      },
    });
    const listened = await handle.listen();
    controlPlaneUrl = listened.url;

    try {
      // Seed goal + budget scope over HTTP
      const goalRes = await reqJson(controlPlaneUrl, 'POST', '/goals', opToken, {
        id: 'goal-relay-1',
        title: 'Run CLI worker with external proxy billing',
        kind: 'finite',
        requireEvidence: false,
      });
      assert.equal(goalRes.status, 201);

      const budgetRes = await reqJson(controlPlaneUrl, 'POST', '/budget/scopes/goal-relay-1', opToken, {
        maxTokens: 2000,
        maxCostUsd: 1.0,
      });
      assert.equal(budgetRes.status, 200);

      // Enqueue worker task and execute via runServerWorkerTick
      const taskRes = await reqJson(controlPlaneUrl, 'POST', '/tasks', opToken, {
        prompt: 'Update app.js',
        goalId: 'goal-relay-1',
        workerRole: 'worker',
      });
      assert.equal(taskRes.status, 201);
      const taskId = (taskRes.body.task as { id: string }).id;

      await runServerWorkerTick(booted.kernel);

      const doneTask = await reqJson(controlPlaneUrl, 'GET', `/tasks/${taskId}`, opToken);
      assert.equal((doneTask.body.task as { status: string }).status, 'completed', JSON.stringify(doneTask.body.task));

      // Verify runner-docker mounted /run/neusym-relay/proxy.sock:ro and invoked onSessionClosed
      assert.ok(
        seenDockerArgs.some((args) => args.some((a) => a.endsWith(':/run/neusym-relay/proxy.sock:ro'))),
        'runner-docker must bind-mount the per-session relay socket read-only'
      );
      assert.equal(closedEvents.length, 1);
      assert.equal(closedEvents[0]!.reason, 'closed');
      assert.equal(closedEvents[0]!.relaySocketPath, join(sockDir, `${closedEvents[0]!.sessionId}.sock`));

      // Verify budget ledger charged exactly once (no double charge from usage_observation in external-proxy mode)
      const ledgerRes = await reqJson(controlPlaneUrl, 'GET', '/budget/scopes/goal-relay-1', opToken);
      assert.equal(ledgerRes.status, 200);
      const ledger = ledgerRes.body.ledger as { usedTokens: number; usedCostUsd: number };
      assert.equal(ledger.usedTokens, 240);
      assert.equal(ledger.usedCostUsd, 0.05);
    } finally {
      for (const entry of activeSockets.values()) {
        await new Promise<void>((res) => entry.server.close(() => res()));
      }
      await handle.close();
      await booted.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
