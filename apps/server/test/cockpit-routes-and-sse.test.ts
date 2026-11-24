import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { ARTIFACTS_PORT, type ArtifactsPort } from '@nsym/contract-artifacts';
import { BUDGET_PORT, type BudgetPort } from '@nsym/contract-budget';
import { GOALS_PORT, type GoalsPort } from '@nsym/contract-goals';
import { SECRETS_PORT, type SecretsPort } from '@nsym/contract-secrets';
import { TASKS_PORT, type TasksPort } from '@nsym/contract-tasks';
import { TOOLS_PORT, type ToolsPort } from '@nsym/contract-tools';
import { WORKSPACE_UI_PORT, type WorkspaceTaskTree, type WorkspaceUiPort } from '@nsym/contract-workspace-ui';
import type { Kernel } from '@nsym/kernel';
import { createOperatorServer, openServerWorkspace } from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');

async function reqJson(
  baseUrl: string,
  method: 'GET' | 'POST',
  path: string,
  token: string,
  body?: unknown
): Promise<{ status: number; body: Record<string, unknown>; headers: Headers }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown>, headers: res.headers };
}

function createCockpitWorkspaceDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nsym-server-cockpit-'));
  writeFileSync(
    join(dir, 'workspace.json'),
    JSON.stringify({
      level: 'draft',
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
        '@nsym/kit-artifacts@0.1.0',
        '@nsym/kit-goals@0.1.0',
        '@nsym/kit-validators@0.1.0',
        '@nsym/kit-completion-gate@0.1.0',
        '@nsym/kit-delegation@0.1.0',
        '@nsym/kit-blackboard@0.1.0',
        '@nsym/kit-workspace-ui@0.1.0',
      ],
      grants: { systemStore: ['tenancy'] },
      kitConfigs: {
        'completion-gate': { requireEvidenceArtifacts: false },
        tasks: { allowedCreateRoles: ['*'] },
      },
    })
  );
  return dir;
}

describe('@nsym/server M4 cockpit routes (task tree, artifacts, goals, budget scopes)', () => {
  it('enforces role guards, task tree ownership/redaction/truncation, artifact safety/redaction/size cap, goals, and budget scopes', async () => {
    const dir = createCockpitWorkspaceDir();
    const coldSecret = 'sk_live_cold_secret_token_88421';
    const prevEnvSecret = process.env.COCKPIT_COLD_SECRET;
    process.env.COCKPIT_COLD_SECRET = coldSecret;
    const ws = await openServerWorkspace(dir, { fallbackRoot: repoRoot });

    const artifactsPort = ws.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT);
    const goalsPort = ws.kernel.requirePort<GoalsPort>(GOALS_PORT);
    const budgetPort = ws.kernel.requirePort<BudgetPort>(BUDGET_PORT);
    const secretsPort = ws.kernel.requirePort<SecretsPort>(SECRETS_PORT);
    const tasksPort = ws.kernel.requirePort<TasksPort>(TASKS_PORT);
    const toolsPort = ws.kernel.requirePort<ToolsPort>(TOOLS_PORT);
    const uiPort = ws.kernel.requirePort<WorkspaceUiPort>(WORKSPACE_UI_PORT);

    // Track getArtifactContent invocations to prove > maxArtifactResponseBytes never reads the blob.
    let contentReads = 0;
    const spiedArtifacts: ArtifactsPort = {
      ...artifactsPort,
      async getArtifactContent(ctx, id) {
        contentReads++;
        return artifactsPort.getArtifactContent(ctx, id);
      },
    };
    const kernelProxy = new Proxy(ws.kernel, {
      get(target, prop, receiver) {
        if (prop === 'getPort') {
          return (portName: string) => {
            if (portName === ARTIFACTS_PORT) return spiedArtifacts;
            return target.getPort(portName);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as Kernel;

    const srv = createOperatorServer({
      kernel: kernelProxy,
      tokens: {
        'op-tok': { tenantId: 't1', actorId: 'op-1', roles: ['operator'] },
        'client-a-tok': { tenantId: 't1', actorId: 'client-a', roles: ['client'] },
        'client-b-tok': { tenantId: 't1', actorId: 'client-b', roles: ['client'] },
      },
      rateLimit: false,
      maxArtifactResponseBytes: 128,
    });

    try {
      const { url } = await srv.listen(0, '127.0.0.1');

      // Seed goals, budget scope, artifacts, and a multi-actor delegation tree
      const ctxOp = ws.kernel.createContext({ tenantId: 't1', actorId: 'op-1' });
      const ctxClientA = ws.kernel.createContext({ tenantId: 't1', actorId: 'client-a' });
      const ctxClientB = ws.kernel.createContext({ tenantId: 't1', actorId: 'client-b' });

      const goal1 = await goalsPort.createGoal(ctxOp, { title: 'Ship M4', kind: 'finite', requireEvidence: false });
      const goal2 = await goalsPort.createGoal(ctxOp, { title: 'Keep lights on', kind: 'continuous', requireEvidence: false });
      await goalsPort.setGoalStatus(ctxOp, goal2.id, 'paused');

      await budgetPort.setScopeBudget(ctxOp, 'scope-m4', { maxTokens: 10_000, maxCostUsd: 5.0 });

      // Save HTML artifact, cold-secret text artifact, and oversized artifact (> 128 bytes)
      const htmlArt = await artifactsPort.saveArtifact(ctxOp, {
        key: 'ui/report.html',
        kind: 'report',
        content: '<html><script>alert(1)</script></html>',
        contentType: 'text/html; charset=utf-8',
        goalId: goal1.id,
      });
      const secretArt = await artifactsPort.saveArtifact(ctxOp, {
        key: 'logs/cold.txt',
        kind: 'data',
        content: `Authorization: ${coldSecret}`,
        contentType: 'text/plain',
        goalId: goal1.id,
      });
      const bigArt = await artifactsPort.saveArtifact(ctxOp, {
        key: 'blobs/large.bin',
        kind: 'data',
        content: 'X'.repeat(256),
        contentType: 'application/octet-stream',
        goalId: goal1.id,
      });

      // Register credential ref AFTER saving secretArt so the secrets cache is completely cold!
      await secretsPort.registerRef(ctxOp, {
        id: 'cred-cold',
        target: 'cockpit-api',
        vaultKey: 'COCKPIT_COLD_SECRET',
      });
      // Confirm cold process does not yet redact without warmTenant
      assert.equal(secretsPort.redactText(ctxOp, coldSecret), coldSecret);

      // 1. Client role is 403 on artifacts.*, goals.*, budget.scope.get
      for (const path of [
        `/artifacts?goalId=${goal1.id}`,
        `/artifacts/${htmlArt.artifact.id}`,
        `/artifacts/${htmlArt.artifact.id}/content`,
        '/goals',
        `/goals/${goal1.id}`,
        '/budget/scopes/scope-m4',
      ]) {
        const res = await reqJson(url, 'GET', path, 'client-a-tok');
        assert.equal(res.status, 403, `expected 403 for client on ${path}, got ${res.status}`);
      }

      // 2. GET /artifacts with no filter -> 400
      const noFilter = await reqJson(url, 'GET', '/artifacts', 'op-tok');
      assert.equal(noFilter.status, 400);

      // 3. GET /artifacts?goalId=...&limit=2 + afterId pagination + GET /artifacts/:id
      const artPage1 = await reqJson(url, 'GET', `/artifacts?goalId=${goal1.id}&limit=2`, 'op-tok');
      assert.equal(artPage1.status, 200);
      const page1Items = artPage1.body.artifacts as { id: string }[];
      assert.equal(page1Items.length, 2);
      const artPage2 = await reqJson(
        url,
        'GET',
        `/artifacts?goalId=${goal1.id}&limit=2&afterId=${encodeURIComponent(page1Items[1]!.id)}`,
        'op-tok'
      );
      assert.equal(artPage2.status, 200);
      assert.equal((artPage2.body.artifacts as { id: string }[]).length, 1);

      const artMeta = await reqJson(url, 'GET', `/artifacts/${htmlArt.artifact.id}`, 'op-tok');
      assert.equal(artMeta.status, 200);
      assert.equal((artMeta.body.artifact as { id: string }).id, htmlArt.artifact.id);
      assert.equal('content' in (artMeta.body.artifact as Record<string, unknown>), false);

      const artMissing = await reqJson(url, 'GET', '/artifacts/missing-art', 'op-tok');
      assert.equal(artMissing.status, 404);
      assert.equal(artMissing.body.error, 'ARTIFACT_NOT_FOUND');

      // 4. artifacts.content: text/html served as text/plain attachment with nosniff
      const htmlRes = await fetch(`${url}/artifacts/${htmlArt.artifact.id}/content`, {
        headers: { authorization: 'Bearer op-tok' },
      });
      assert.equal(htmlRes.status, 200);
      assert.equal(htmlRes.headers.get('content-type'), 'text/plain; charset=utf-8');
      assert.equal(htmlRes.headers.get('content-disposition'), 'attachment');
      assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(await htmlRes.text(), '<html><script>alert(1)</script></html>');

      // 5. artifacts.content: cold-process secret is warmed and redacted
      const secretRes = await fetch(`${url}/artifacts/${secretArt.artifact.id}/content`, {
        headers: { authorization: 'Bearer op-tok' },
      });
      assert.equal(secretRes.status, 200);
      const secretBody = await secretRes.text();
      assert.equal(secretBody.includes(coldSecret), false, 'cold secret must be redacted');
      assert.ok(secretBody.includes('[REDACTED]'));

      // 6. artifacts.content above limit -> 413 ARTIFACT_TOO_LARGE, and blob was NEVER read
      const readsBeforeBig = contentReads;
      const bigRes = await reqJson(url, 'GET', `/artifacts/${bigArt.artifact.id}/content`, 'op-tok');
      assert.equal(bigRes.status, 413);
      assert.equal(bigRes.body.error, 'ARTIFACT_TOO_LARGE');
      assert.equal(contentReads, readsBeforeBig, 'oversized artifact must not read blob content');

      // 7. Goals routes
      const allGoals = await reqJson(url, 'GET', '/goals?limit=1', 'op-tok');
      assert.equal(allGoals.status, 200);
      assert.equal((allGoals.body.goals as unknown[]).length, 1);
      const pausedGoals = await reqJson(url, 'GET', '/goals?status=paused', 'op-tok');
      assert.equal(pausedGoals.status, 200);
      assert.equal((pausedGoals.body.goals as { id: string }[]).length, 1);
      assert.equal((pausedGoals.body.goals as { id: string }[])[0]!.id, goal2.id);

      const getGoal = await reqJson(url, 'GET', `/goals/${goal1.id}`, 'op-tok');
      assert.equal(getGoal.status, 200);
      assert.equal((getGoal.body.goal as { title: string }).title, 'Ship M4');
      const missingGoal = await reqJson(url, 'GET', '/goals/no-such-goal', 'op-tok');
      assert.equal(missingGoal.status, 404);
      assert.equal(missingGoal.body.error, 'GOAL_NOT_FOUND');

      // 8. Budget scope route
      const gotScope = await reqJson(url, 'GET', '/budget/scopes/scope-m4', 'op-tok');
      assert.equal(gotScope.status, 200);
      assert.equal((gotScope.body.ledger as { scopeId: string }).scopeId, 'scope-m4');
      const missingScope = await reqJson(url, 'GET', '/budget/scopes/no-such-scope', 'op-tok');
      assert.equal(missingScope.status, 404);
      assert.equal(missingScope.body.error, 'BUDGET_SCOPE_NOT_FOUND');

      // 9. Task tree routes: root owned by client-a, child1 owned by client-a, child2 owned by client-b + grandchild under child2
      const rootTask = await tasksPort.createTask(ctxClientA, { prompt: 'Root task for client-a' });
      // Attach an artifact, a checkpoint with usage + executorState, and a blackboard lease to rootTask!
      await artifactsPort.saveArtifact(ctxOp, {
        key: 'tree/root-evidence.json',
        kind: 'evidence',
        content: '{"ok":true}',
        contentType: 'application/json',
        taskId: rootTask.id,
        trusted: true,
      });

      // Run rootTask using scripted model so it acquires a blackboard lease, spawns child A, and parks on
      // delegation.await (keeping its activeRunId, checkpoint.usage, executorState, AND its live lease!).
      const model = ws.kernel.requirePort<{ enqueue(...turns: unknown[]): void }>('model@1');
      model.enqueue(
        {
          toolCalls: [
            {
              id: 'acq-1',
              toolName: 'blackboard.acquire',
              args: { resourceScope: 'repo:tree', paths: ['src/index.ts'], ttlMs: 60_000 },
            },
          ],
          usage: { inputTokens: 80, outputTokens: 20, costUsd: 0.002 },
        },
        {
          toolCalls: [
            {
              id: 'del-a',
              toolName: 'delegation.delegate',
              args: { prompt: 'Child owned by client-a' },
            },
          ],
          usage: { inputTokens: 90, outputTokens: 25, costUsd: 0.003 },
        }
      );
      const ranRoot = await tasksPort.runTask(ctxClientA, rootTask.id);
      assert.equal(ranRoot.status, 'waiting');
      assert.ok(ranRoot.activeRunId);

      // Spawn a second child under rootTask owned by client-b (simulating a kit/host attaching a foreign-actor child),
      // and a grandchild under that foreign child owned by client-a (must ALSO be dropped with its parent's subtree!).
      const delStartB = await toolsPort.invoke(
        ws.kernel.createContext({ tenantId: 't1', actorId: 'client-b', taskId: rootTask.id }),
        { toolName: 'delegation.start', args: { prompt: 'Foreign child for client-b' } }
      );
      assert.equal(delStartB.status, 'ok');
      const foreignChildId = (delStartB.data as { childTaskId: string }).childTaskId;

      const delGrandchild = await toolsPort.invoke(
        ws.kernel.createContext({ tenantId: 't1', actorId: 'client-a', taskId: foreignChildId }),
        { toolName: 'delegation.start', args: { prompt: 'Grandchild under foreign child' } }
      );
      assert.equal(delGrandchild.status, 'ok');
      const grandchildId = (delGrandchild.data as { childTaskId: string }).childTaskId;

      // Client B trying to inspect Client A's root tree -> 403
      const clientBForbidden = await reqJson(url, 'GET', `/workspace/tasks/${rootTask.id}/tree`, 'client-b-tok');
      assert.equal(clientBForbidden.status, 403);

      // Client A inspecting its own tree -> sees root + child A, NEVER foreign child B or its grandchild, NEVER usage/artifacts/leases
      const clientATree = await reqJson(url, 'GET', `/workspace/tasks/${rootTask.id}/tree`, 'client-a-tok');
      assert.equal(clientATree.status, 200);
      const clientNodes = (clientATree.body as unknown as WorkspaceTaskTree).nodes;
      assert.equal(clientNodes.length, 2);
      assert.equal(clientNodes.some((n) => n.taskId === foreignChildId), false);
      assert.equal(clientNodes.some((n) => n.taskId === grandchildId), false);
      for (const n of clientNodes) {
        assert.equal(n.usage, undefined, 'client must not receive usage');
        assert.equal(n.artifacts, undefined, 'client must not receive artifacts');
        assert.equal(n.leases, undefined, 'client must not receive leases');
      }

      // Operator inspecting tree -> sees all 4 nodes, usage, artifacts, leases, and ZERO executorState
      const opTree = await reqJson(url, 'GET', `/workspace/tasks/${rootTask.id}/tree`, 'op-tok');
      assert.equal(opTree.status, 200);
      const opBody = opTree.body as unknown as WorkspaceTaskTree;
      assert.equal(opBody.nodes.length, 4);
      assert.equal(opBody.truncated, false);
      assert.ok(opBody.nodes[0]?.usage && opBody.nodes[0].usage.modelCalls >= 1);
      assert.equal(opBody.nodes[0]?.artifacts?.length, 1);
      assert.equal(opBody.nodes[0]?.leases?.length, 1);
      assert.equal(JSON.stringify(opBody).includes('executorState'), false);

      // Tree larger than maxNodes -> truncated: true
      const truncTree = await reqJson(url, 'GET', `/workspace/tasks/${rootTask.id}/tree?maxNodes=2`, 'op-tok');
      assert.equal(truncTree.status, 200);
      const truncBody = truncTree.body as unknown as WorkspaceTaskTree;
      assert.equal(truncBody.nodes.length, 2);
      assert.equal(truncBody.truncated, true);

      // Confirm uiPort.getTaskTree is wired properly
      assert.ok(typeof uiPort.getTaskTree === 'function');
    } finally {
      if (prevEnvSecret === undefined) delete process.env.COCKPIT_COLD_SECRET;
      else process.env.COCKPIT_COLD_SECRET = prevEnvSecret;
      await srv.close();
      await ws.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('redacts every artifact whose bytes are text, whatever content type it was stored under', async () => {
    const dir = createCockpitWorkspaceDir();
    const secret = 'sk_live_textual_types_secret_55120';
    const prevEnvSecret = process.env.COCKPIT_TEXTUAL_SECRET;
    process.env.COCKPIT_TEXTUAL_SECRET = secret;
    const ws = await openServerWorkspace(dir, { fallbackRoot: repoRoot });
    const srv = createOperatorServer({
      kernel: ws.kernel,
      tokens: { 'op-tok': { tenantId: 't1', actorId: 'op-1', roles: ['operator'] } },
      rateLimit: false,
    });
    try {
      const { url } = await srv.listen(0, '127.0.0.1');
      const artifactsPort = ws.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT);
      const secretsPort = ws.kernel.requirePort<SecretsPort>(SECRETS_PORT);
      const ctx = ws.kernel.createContext({ tenantId: 't1', actorId: 'op-1' });

      // Stored content type -> the type the route answers with. The secret must never come back.
      const cases: readonly (readonly [string, string])[] = [
        ['application/xml', 'text/plain; charset=utf-8'],
        ['application/atom+xml', 'text/plain; charset=utf-8'],
        ['image/svg+xml', 'text/plain; charset=utf-8'],
        ['application/yaml', 'text/plain; charset=utf-8'],
        ['application/x-yaml', 'text/plain; charset=utf-8'],
        ['application/x-ndjson', 'text/plain; charset=utf-8'],
        ['application/jsonl', 'text/plain; charset=utf-8'],
        ['application/toml', 'text/plain; charset=utf-8'],
        ['application/csv', 'text/plain; charset=utf-8'],
        ['application/javascript', 'text/plain; charset=utf-8'],
        ['text/csv', 'text/plain; charset=utf-8'],
        ['application/vnd.api+json', 'application/json'],
        ['Application/Problem+JSON; charset=utf-8', 'application/json'],
        // Not a textual type, but the bytes are text: the saver (often the model) picks the type, so
        // the type alone cannot exempt them from redaction.
        ['application/octet-stream', 'application/octet-stream'],
        ['application/x-made-up', 'application/octet-stream'],
        ['not a media type', 'application/octet-stream'],
      ];
      const saved: { id: string; stored: string; expected: string }[] = [];
      for (const [stored, expected] of cases) {
        const res = await artifactsPort.saveArtifact(ctx, {
          key: `typed/${saved.length}`,
          kind: 'data',
          content: `token: ${secret}\n`,
          contentType: stored,
        });
        saved.push({ id: res.artifact.id, stored, expected });
      }
      // Bytes that are not UTF-8 are binary: sent as they are, never re-encoded.
      const binaryBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0x80]);
      const binary = await artifactsPort.saveArtifact(ctx, {
        key: 'typed/binary',
        kind: 'data',
        content: binaryBytes,
        contentType: 'image/png',
      });

      // Register the credential only now, so the save above kept the value and the process is cold.
      await secretsPort.registerRef(ctx, { id: 'cred-textual', target: 'textual-api', vaultKey: 'COCKPIT_TEXTUAL_SECRET' });

      for (const s of saved) {
        const res = await fetch(`${url}/artifacts/${s.id}/content`, { headers: { authorization: 'Bearer op-tok' } });
        assert.equal(res.status, 200, `status for "${s.stored}"`);
        assert.equal(res.headers.get('content-type'), s.expected, `response type for "${s.stored}"`);
        assert.equal(res.headers.get('content-disposition'), 'attachment');
        const body = await res.text();
        assert.equal(body.includes(secret), false, `secret leaked for stored type "${s.stored}"`);
        assert.ok(body.includes('[REDACTED]'), `no redaction marker for stored type "${s.stored}"`);
      }

      const binRes = await fetch(`${url}/artifacts/${binary.artifact.id}/content`, {
        headers: { authorization: 'Bearer op-tok' },
      });
      assert.equal(binRes.status, 200);
      assert.equal(binRes.headers.get('content-type'), 'application/octet-stream');
      assert.deepEqual(new Uint8Array(await binRes.arrayBuffer()), binaryBytes);
    } finally {
      if (prevEnvSecret === undefined) delete process.env.COCKPIT_TEXTUAL_SECRET;
      else process.env.COCKPIT_TEXTUAL_SECRET = prevEnvSecret;
      await srv.close();
      await ws.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
