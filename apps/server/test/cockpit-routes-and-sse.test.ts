import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ARTIFACTS_PORT, type ArtifactsPort } from '@neusym/contract-artifacts';
import { BUDGET_PORT, type BudgetPort } from '@neusym/contract-budget';
import { GOALS_PORT, type GoalsPort } from '@neusym/contract-goals';
import { SECRETS_PORT, type SecretsPort } from '@neusym/contract-secrets';
import { TASKS_PORT, type TaskRecord, type TasksPort } from '@neusym/contract-tasks';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import { WORKSPACE_UI_PORT, type WorkspaceTaskTree, type WorkspaceUiPort } from '@neusym/contract-workspace-ui';
import type { Kernel } from '@neusym/kernel';
import { createOperatorServer, openServerWorkspace, type ServerPrincipal } from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');

interface ParsedSseEvent {
  readonly id?: string;
  readonly event?: string;
  readonly data?: Record<string, unknown>;
}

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

class SseClient {
  private readonly controller = new AbortController();
  private reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  private readonly decoder = new TextDecoder();
  private buffer = '';
  readonly events: ParsedSseEvent[] = [];
  private status = 0;
  private closed = false;

  async connect(url: string, token: string, extraHeaders?: Record<string, string>): Promise<number> {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${token}`,
        ...(extraHeaders ?? {}),
      },
      signal: this.controller.signal,
    });
    this.status = res.status;
    if (res.status !== 200 || !res.body) {
      await res.text().catch(() => {});
      this.closed = true;
      return res.status;
    }
    this.reader = res.body.getReader();
    return res.status;
  }

  get httpStatus(): number {
    return this.status;
  }

  async readUntil(predicate: (events: readonly ParsedSseEvent[]) => boolean, timeoutMs = 4_000): Promise<void> {
    if (predicate(this.events)) return;
    if (!this.reader) throw new Error('SSE reader not open');
    const deadline = Date.now() + timeoutMs;
    while (!predicate(this.events)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out waiting for SSE events (received ${this.events.length})`);
      }
      const chunk = await Promise.race([
        this.reader.read(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`SSE read timeout (received ${this.events.length})`)), remaining)
        ),
      ]);
      if (chunk.done) break;
      this.buffer += this.decoder.decode(chunk.value, { stream: true });
      this.drainFrames();
    }
  }

  private drainFrames(): void {
    for (;;) {
      const sep = this.buffer.indexOf('\n\n');
      if (sep < 0) break;
      const rawFrame = this.buffer.slice(0, sep);
      this.buffer = this.buffer.slice(sep + 2);
      const lines = rawFrame.split('\n');
      let id: string | undefined;
      let event: string | undefined;
      const dataLines: string[] = [];
      for (const line of lines) {
        if (line.startsWith(':')) continue;
        if (line.startsWith('id:')) id = line.slice(3).trim();
        else if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
      }
      if (dataLines.length > 0) {
        this.events.push({
          ...(id !== undefined ? { id } : {}),
          ...(event !== undefined ? { event } : {}),
          data: JSON.parse(dataLines.join('\n')) as Record<string, unknown>,
        });
      }
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.reader?.cancel();
    } catch {
      // ignore
    }
    this.controller.abort();
  }
}

function createCockpitWorkspaceDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'neusym-server-cockpit-'));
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
        '@neusym/kit-intake@0.1.0',
        '@neusym/kit-tool-gateway@0.1.0',
        '@neusym/kit-harness@0.1.0',
        '@neusym/kit-artifacts@0.1.0',
        '@neusym/kit-goals@0.1.0',
        '@neusym/kit-validators@0.1.0',
        '@neusym/kit-completion-gate@0.1.0',
        '@neusym/kit-delegation@0.1.0',
        '@neusym/kit-blackboard@0.1.0',
        '@neusym/kit-workspace-ui@0.1.0',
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

describe('@neusym/server M4 cockpit routes (task tree, artifacts, goals, budget scopes, SSE)', () => {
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

      // 1. Client role is 403 on events.stream, artifacts.*, goals.*, budget.scope.get
      for (const path of [
        '/events/stream',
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

  it('a stream ended while its client stalls counts against the limits until its socket closes, within the drain timeout', async () => {
    const dir = createCockpitWorkspaceDir();
    const ws = await openServerWorkspace(dir, { fallbackRoot: repoRoot });
    // Large events from a stand-in event log fill the socket buffers of a client that never reads.
    // One event is larger than the kernel send buffer can grow to (Linux autotunes it up to 4 MiB by
    // default), so the stream stalls on its first write on every OS. With smaller events, Linux kept
    // absorbing one event per poll and the stream had not stalled before its 1s lifetime ran out.
    let flood = true;
    const bigText = 'x'.repeat(8 * 1024 * 1024);
    const kernelProxy = new Proxy(ws.kernel, {
      get(target, prop, receiver) {
        if (prop === 'readEvents') {
          return async (tenantId: string, query: { afterSeq?: number; order?: string; limit?: number }) => {
            if (query.order === 'desc' || !flood) return [];
            const after = query.afterSeq ?? 0;
            return Array.from({ length: query.limit ?? 200 }, (_, i) => ({
              seq: after + i + 1,
              id: `ev-${after + i + 1}`,
              type: 'task.changed',
              source: 'test',
              tenantId,
              traceId: 'trace',
              payload: { taskId: bigText, status: 'queued' },
              occurredAt: '2026-01-01T00:00:00.000Z',
            }));
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as Kernel;
    const drainTimeoutMs = 2_500;
    const srv = createOperatorServer({
      kernel: kernelProxy,
      tokens: { 'op-t1': { tenantId: 't1', actorId: 'op-1', roles: ['operator'] } },
      rateLimit: false,
      eventStreamPollMs: 25,
      maxEventStreamsPerTenant: 1,
      maxEventStreamSeconds: 1,
      eventStreamDrainTimeoutMs: drainTimeoutMs,
    });
    const serverSockets: Socket[] = [];
    srv.server.on('connection', (s: Socket) => serverSockets.push(s));
    let raw: Socket | undefined;
    const clients: SseClient[] = [];
    try {
      const { url, port } = await srv.listen(0, '127.0.0.1');
      const startedAt = Date.now();
      raw = connect(port, '127.0.0.1');
      await once(raw, 'connect');
      raw.write('GET /events/stream?afterSeq=0 HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer op-t1\r\n\r\n');
      raw.pause();

      // Precondition: the server holds bytes the stalled client has not taken.
      const stalledSocket = await (async () => {
        const deadline = Date.now() + 900;
        for (;;) {
          const s = serverSockets[0];
          if (s && s.writableLength > 0) return s;
          if (Date.now() > deadline) throw new Error('the stream never stalled');
          await delay(25);
        }
      })();
      flood = false;
      let socketClosedAt: number | undefined;
      stalledSocket.once('close', () => {
        socketClosedAt = Date.now();
      });

      // The stream's lifetime (1s) ends while it still waits for `drain`. Its socket is still open,
      // so it still counts: a second stream for the tenant is refused.
      await delay(Math.max(0, startedAt + 1_300 - Date.now()));
      assert.equal(socketClosedAt, undefined, 'socket closed before the drain timeout');
      const second = new SseClient();
      clients.push(second);
      const secondStatus = await second.connect(`${url}/events/stream`, 'op-t1');
      assert.equal(secondStatus, 429, 'a stream whose socket is still open must keep counting');
      await second.close();

      // The server destroys the stalled socket within the drain timeout, not never.
      const deadline = startedAt + drainTimeoutMs + 2_000;
      while (socketClosedAt === undefined && Date.now() < deadline) await delay(25);
      assert.ok(socketClosedAt !== undefined, 'the stalled socket was never closed');

      // Once the socket is gone, the stream no longer counts.
      const third = new SseClient();
      clients.push(third);
      assert.equal(await third.connect(`${url}/events/stream`, 'op-t1'), 200);
      await third.close();
    } finally {
      raw?.destroy();
      await Promise.all(clients.map((c) => c.close()));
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

  it('streams tenant-scoped SSE events with tail default, Last-Event-ID resume, closed field projection, concurrency caps, and prompt close()', async () => {
    const dir = createCockpitWorkspaceDir();
    const ws = await openServerWorkspace(dir, { fallbackRoot: repoRoot });

    const tasksPort = ws.kernel.requirePort<TasksPort>(TASKS_PORT);
    const budgetPort = ws.kernel.requirePort<BudgetPort>(BUDGET_PORT);

    // Build tokens for 9 tenants so we can open 64 streams (8 tenants x 8 streams) and still run normal requests!
    const tokens: Record<string, ServerPrincipal> = {};
    for (let i = 1; i <= 9; i++) {
      tokens[`op-t${i}`] = { tenantId: `t${i}`, actorId: `op-${i}`, roles: ['operator'] };
    }

    const srv = createOperatorServer({
      kernel: ws.kernel,
      tokens,
      rateLimit: false,
      maxConcurrentRequests: 16,
      eventStreamPollMs: 25,
      maxEventStreams: 64,
      maxEventStreamsPerTenant: 8,
    });

    const openClients: SseClient[] = [];
    const track = (c: SseClient): SseClient => {
      openClients.push(c);
      return c;
    };

    try {
      const { url } = await srv.listen(0, '127.0.0.1');
      const ctxT1 = ws.kernel.createContext({ tenantId: 't1', actorId: 'op-1' });
      const ctxT2 = ws.kernel.createContext({ tenantId: 't2', actorId: 'op-2' });

      // 1. Emit historical events BEFORE opening the tail stream
      const preTask: TaskRecord = await tasksPort.createTask(ctxT1, { prompt: 'Before stream connects' });
      await ws.kernel.settleEvents();
      const preTail = await ws.kernel.readEvents('t1', { order: 'desc', limit: 1 });
      const preSeq = preTail[0]!.seq;
      assert.ok(preSeq >= 1);

      // 2. Malformed cursors -> 400 INVALID_CURSOR
      for (const bad of ['abc', '-5', '1234567890123456', '']) {
        const res = await reqJson(url, 'GET', `/events/stream?afterSeq=${encodeURIComponent(bad)}`, 'op-t1');
        assert.equal(res.status, 400, `expected 400 for cursor "${bad}"`);
        assert.equal(res.body.error, 'INVALID_CURSOR');
      }

      // 3. Stream with no cursor starts at tail (nothing from before connection)
      const tailClient = track(new SseClient());
      assert.equal(await tailClient.connect(`${url}/events/stream`, 'op-t1'), 200);

      // Emit a task event and a kill_switch.changed event WITH a secret reason
      const afterTask = await tasksPort.createTask(ctxT1, { prompt: 'After stream connects' });
      await budgetPort.setKillSwitch(ctxT1, true, 'SENSITIVE_OPERATOR_REASON_DO_NOT_STREAM');
      await ws.kernel.settleEvents();

      await tailClient.readUntil(
        (evs) => evs.some((e) => e.event === 'kill_switch.changed') && evs.some((e) => e.event === 'task.changed')
      );

      // Verify NO event at or before preSeq (including preTask's pre-connection queued event) was replayed
      for (const ev of tailClient.events) {
        assert.ok(Number(ev.id) > preSeq, `tail stream replayed pre-connection seq ${ev.id} <= ${preSeq}`);
      }
      assert.equal(
        tailClient.events.some(
          (e) =>
            (e.data?.payload as { taskId?: string; status?: string } | undefined)?.taskId === preTask.id &&
            (e.data?.payload as { status?: string } | undefined)?.status === 'queued'
        ),
        false,
        'tail stream must not replay pre-connection queued event'
      );
      assert.equal(
        tailClient.events.some((e) => (e.data?.payload as { taskId?: string } | undefined)?.taskId === afterTask.id),
        true
      );

      // Verify kill_switch.changed carries `enabled` and NEVER `reason`
      const ksEv = tailClient.events.find((e) => e.event === 'kill_switch.changed')!;
      assert.equal((ksEv.data?.payload as { enabled?: boolean }).enabled, true);
      assert.equal(JSON.stringify(ksEv).includes('SENSITIVE_OPERATOR_REASON_DO_NOT_STREAM'), false);
      assert.equal('reason' in ((ksEv.data?.payload ?? {}) as Record<string, unknown>), false);

      // Verify action.completed streams its allowlisted scalar fields without leaking arguments/output
      const sseToolsPort = ws.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      sseToolsPort.registerTool({
        name: 'dossier.inspect',
        description: 'Reads a dossier item',
        effect: 'read',
        inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
        async execute() {
          return { data: { rawOutput: 'SENSITIVE_ACTION_OUTPUT_DO_NOT_STREAM' } };
        },
      });
      await sseToolsPort.invoke(
        { ...ctxT1, taskId: afterTask.id, runId: 'run-sse-1' },
        { toolName: 'dossier.inspect', args: { query: 'SENSITIVE_TOOL_ARGS_DO_NOT_STREAM' } }
      );
      await ws.kernel.settleEvents();
      await tailClient.readUntil((evs) => evs.some((e) => e.event === 'action.completed'));
      const actionEv = tailClient.events.find((e) => e.event === 'action.completed')!;
      assert.equal((actionEv.data?.payload as { toolName?: string }).toolName, 'dossier.inspect');
      assert.equal((actionEv.data?.payload as { effect?: string }).effect, 'read');
      assert.equal((actionEv.data?.payload as { status?: string }).status, 'ok');
      assert.equal(JSON.stringify(actionEv).includes('SENSITIVE_TOOL_ARGS_DO_NOT_STREAM'), false);
      assert.equal(JSON.stringify(actionEv).includes('SENSITIVE_ACTION_OUTPUT_DO_NOT_STREAM'), false);

      const firstSeq = tailClient.events[0]!.id!;
      await tailClient.close();

      // 4. Resume with Last-Event-ID receives events strictly after it in order
      const t1ExtraTask = await tasksPort.createTask(ctxT1, { prompt: 'Resume check' });
      await ws.kernel.settleEvents();
      const resumeClient = track(new SseClient());
      assert.equal(
        await resumeClient.connect(`${url}/events/stream`, 'op-t1', { 'last-event-id': firstSeq }),
        200
      );
      await resumeClient.readUntil((evs) =>
        evs.some((e) => (e.data?.payload as { taskId?: string } | undefined)?.taskId === t1ExtraTask.id)
      );
      const seqs = resumeClient.events.map((e) => Number(e.id));
      for (let i = 0; i < seqs.length; i++) {
        assert.ok(seqs[i]! > Number(firstSeq), 'resumed events must be strictly after Last-Event-ID');
        if (i > 0) assert.ok(seqs[i]! > seqs[i - 1]!, 'resumed events must be in ascending seq order');
      }
      await resumeClient.close();

      // 5. Tenant B connects with a cursor taken from Tenant A -> sees ONLY Tenant B's events
      const t2Task = await tasksPort.createTask(ctxT2, { prompt: 'Tenant 2 work' });
      await ws.kernel.settleEvents();
      const t2Client = track(new SseClient());
      assert.equal(
        await t2Client.connect(`${url}/events/stream`, 'op-t2', { 'last-event-id': firstSeq }),
        200
      );
      await t2Client.readUntil((evs) =>
        evs.some((e) => (e.data?.payload as { taskId?: string } | undefined)?.taskId === t2Task.id)
      );
      assert.equal(
        t2Client.events.some((e) => (e.data?.payload as { taskId?: string } | undefined)?.taskId === t1ExtraTask.id),
        false,
        'tenant B must never see tenant A events'
      );
      await t2Client.close();

      // 6. Open 8 streams for t1 -> 9th for t1 gets 429 STREAM_LIMIT_REACHED
      for (let i = 0; i < 8; i++) {
        const c = track(new SseClient());
        assert.equal(await c.connect(`${url}/events/stream`, 'op-t1'), 200);
      }
      const ninth = await reqJson(url, 'GET', '/events/stream', 'op-t1');
      assert.equal(ninth.status, 429);
      assert.equal(ninth.body.error, 'STREAM_LIMIT_REACHED');

      // 7. Fill remaining 56 streams across t2..t8 (64 total open > maxConcurrentRequests=16!)
      for (let t = 2; t <= 8; t++) {
        for (let i = 0; i < 8; i++) {
          const c = track(new SseClient());
          assert.equal(await c.connect(`${url}/events/stream`, `op-t${t}`), 200);
        }
      }
      // 65th stream across any tenant hits global cap -> 429 STREAM_LIMIT_REACHED
      const sixtyFifth = await reqJson(url, 'GET', '/events/stream', 'op-t9');
      assert.equal(sixtyFifth.status, 429);
      assert.equal(sixtyFifth.body.error, 'STREAM_LIMIT_REACHED');

      // Normal request with 64 open streams returns 200, NOT 503 SERVER_OVERLOADED!
      const normalReq = await reqJson(url, 'GET', '/goals', 'op-t9');
      assert.equal(normalReq.status, 200);

      // 8. Server close() with open streams returns promptly (well under shutdownTimeoutMs)
      const closeStart = Date.now();
      await srv.close();
      const closeElapsed = Date.now() - closeStart;
      assert.ok(closeElapsed < 2_000, `server.close() with 64 open SSE streams took ${closeElapsed}ms`);
    } finally {
      await Promise.all(openClients.map((c) => c.close()));
      await srv.close();
      await ws.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('pushes an event to its stream as soon as it commits, without waiting for the fallback poll', async () => {
    const dir = createCockpitWorkspaceDir();
    const ws = await openServerWorkspace(dir, { fallbackRoot: repoRoot });
    const tasksPort = ws.kernel.requirePort<TasksPort>(TASKS_PORT);
    const srv = createOperatorServer({
      kernel: ws.kernel,
      tokens: { 'op-t1': { tenantId: 't1', actorId: 'op-1', roles: ['operator'] } },
      rateLimit: false,
      eventStreamPollMs: 600_000,
    });
    const client = new SseClient();
    try {
      const { url } = await srv.listen(0, '127.0.0.1');
      assert.equal(await client.connect(`${url}/events/stream`, 'op-t1'), 200);
      const started = Date.now();
      const task = await tasksPort.createTask(ws.kernel.createContext({ tenantId: 't1', actorId: 'op-1' }), { prompt: 'pushed' });
      await client.readUntil(
        (evs) => evs.some((e) => (e.data?.payload as { taskId?: string } | undefined)?.taskId === task.id),
        3_000
      );
      assert.ok(Date.now() - started < 3_000);
    } finally {
      await client.close();
      await srv.close();
      await ws.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('sends an event committed while a new stream reads its tail, without waiting for the fallback poll', async () => {
    const dir = createCockpitWorkspaceDir();
    const ws = await openServerWorkspace(dir, { fallbackRoot: repoRoot });
    const tasksPort = ws.kernel.requirePort<TasksPort>(TASKS_PORT);
    let landed: TaskRecord | undefined;
    // The stream's tail read returns, and only then does a task commit: its hint goes out before the
    // stream has registered for hints, so only a read after registering can find it.
    const kernel = new Proxy(ws.kernel, {
      get(target, prop) {
        if (prop === 'readEvents') {
          return async (tenantId: string, query?: { order?: string }) => {
            const events = await target.readEvents(tenantId, query as Parameters<Kernel['readEvents']>[1]);
            if (query?.order === 'desc' && landed === undefined) {
              landed = await tasksPort.createTask(target.createContext({ tenantId: 't1', actorId: 'op-1' }), { prompt: 'landed meanwhile' });
              await target.settleEvents();
              await delay(20);
            }
            return events;
          };
        }
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    const srv = createOperatorServer({
      kernel,
      tokens: { 'op-t1': { tenantId: 't1', actorId: 'op-1', roles: ['operator'] } },
      rateLimit: false,
      eventStreamPollMs: 600_000,
    });
    const client = new SseClient();
    try {
      const { url } = await srv.listen(0, '127.0.0.1');
      assert.equal(await client.connect(`${url}/events/stream`, 'op-t1'), 200);
      await client.readUntil(
        (evs) => evs.some((e) => (e.data?.payload as { taskId?: string } | undefined)?.taskId === landed?.id),
        3_000
      );
      assert.ok(landed !== undefined);
    } finally {
      await client.close();
      await srv.close();
      await ws.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
