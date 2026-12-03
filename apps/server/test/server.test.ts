import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { A2A_PORT } from '@neusym/contract-a2a';
import { APPROVALS_PORT, type ApprovalsPort } from '@neusym/contract-approvals';
import { IDENTITY_PORT, type IdentityDriver } from '@neusym/contract-identity';
import { EVENT_ROUTER_PORT } from '@neusym/contract-event-router';
import { INTAKE_PORT, type IntakePort } from '@neusym/contract-intake';
import { OPERATIONS_PORT, type OperationsPort } from '@neusym/contract-operations';
import { SCHEDULER_PORT, TIMER_SIGNAL_KIND, type SchedulerPort } from '@neusym/contract-scheduler';
import { SUPPLY_CHAIN_PORT, type SupplyChainPort } from '@neusym/contract-supply-chain';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { POINT_ACTION_EXECUTE, TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import { createLocalTokenIdentityDriver } from '@neusym/driver-identity-local-token';
import type { Kernel } from '@neusym/kernel';
import { computePackageDigest } from '@neusym/loader';
import {
  assertServerAuthConfigured,
  createOperatorServer,
  describeDeliveryIssue,
  openServerWorkspace,
  parseWebhookConfig,
  registerWebhookProducers,
  runServerWorkerTick,
  signWebhookPayload,
  type ServerRequestRecord,
} from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');
const demoDir = resolve(repoRoot, 'examples/demo-product');
const hasSupplyChainKit = existsSync(join(repoRoot, 'kits/safety/supply-chain/src'));

function createTempCommitWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'neusym-server-ws-'));
  writeFileSync(
    join(dir, 'workspace.json'),
    JSON.stringify(
      {
        level: 'commit',
        profile: 'test',
        kits: [
          '@neusym/kit-intake@0.1.0',
          '@neusym/kit-tasks@0.1.0',
          '@neusym/kit-harness@0.1.0',
          '@neusym/kit-tool-gateway@0.1.0',
          '@neusym/kit-secrets@0.1.0',
          '@neusym/kit-budget@0.1.0',
          '@neusym/kit-tenancy@0.1.0',
          '@neusym/kit-injection-guard@0.1.0',
          '@neusym/kit-observability@0.1.0',
          '@neusym/kit-diagnostics@0.1.0',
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
      },
      null,
      2
    )
  );
  return dir;
}

describe('@neusym/server (HTTP approval API, session binding, and signed webhooks)', () => {
  it('enforces Bearer auth, authenticated session-id binding, approval API, audit verify, and HMAC replay-checked webhooks', async () => {
    const wsDir = createTempCommitWorkspace();
    let nowMs = 1_750_000_000_000;
    const fakeClock = {
      nowMs: () => nowMs,
      nowIso: () => new Date(nowMs).toISOString(),
    };

    const ws = await openServerWorkspace(wsDir, {
      fallbackRoot: repoRoot,
      clock: fakeClock,
      runtimeOverrides: {
        model: { turns: [{ text: 'ok' }] },
        vault: { env: {} },
      },
    });
    const webhookSecret = 'whsec_test_signing_key';
    const crmProducerToken = 'prod_crm_secret';

    const intake = ws.kernel.requirePort<IntakePort>(INTAKE_PORT);
    await intake.registerTrustedProducer(ws.kernel.createContext({ tenantId: 'tenant-a' }), 'crm', crmProducerToken);

    const srv = createOperatorServer({
      kernel: ws.kernel,
      clock: fakeClock,
      tokens: {
        'tok-alice': { tenantId: 'tenant-a', actorId: 'alice', roles: ['client'] },
        'tok-bob': { tenantId: 'tenant-a', actorId: 'bob', roles: ['approver', 'operator', 'client'] },
      },
      webhooks: {
        crm: { secret: webhookSecret, tenantId: 'tenant-a', producerToken: crmProducerToken },
      },
    });

    try {
      const { url } = await srv.listen(0, '127.0.0.1');

      // 1. Public health endpoint (minimal: never exposes level or loaded kits inventory)
      const health = await fetch(`${url}/health`);
      assert.equal(health.status, 200);
      assert.equal(health.headers.get('content-security-policy'), "default-src 'none'; frame-ancestors 'none'");
      assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(health.headers.get('x-frame-options'), 'DENY');
      assert.equal(health.headers.get('cache-control'), 'no-store');
      assert.equal(health.headers.get('referrer-policy'), 'no-referrer');
      const healthBody = (await health.json()) as Record<string, unknown>;
      assert.deepEqual(healthBody, { status: 'ok' });

      // 2. Unauthenticated request is refused with 401
      const noAuth = await fetch(`${url}/approvals`);
      assert.equal(noAuth.status, 401);

      // 3. Authenticated session-id binding (§7 #17): Alice mints a session; Bob cannot hijack it
      const createRes = await fetch(`${url}/tasks`, {
        method: 'POST',
        headers: { authorization: 'Bearer tok-alice', 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'Inspect account 1' }),
      });
      assert.equal(createRes.status, 201);
      const created = (await createRes.json()) as { task: { id: string }; sessionId: string };
      assert.ok(created.sessionId);

      // Alice can reuse her own session
      const reuseOwn = await fetch(`${url}/tasks`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer tok-alice',
          'content-type': 'application/json',
          'x-session-id': created.sessionId,
        },
        body: JSON.stringify({ prompt: 'Follow-up in same session' }),
      });
      assert.equal(reuseOwn.status, 201);

      // Bob trying to post into Alice's session is rejected with 403 SESSION_OWNER_MISMATCH
      const hijack = await fetch(`${url}/tasks`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer tok-bob',
          'content-type': 'application/json',
          'x-session-id': created.sessionId,
        },
        body: JSON.stringify({ prompt: 'Injected into foreign session' }),
      });
      assert.equal(hijack.status, 403);
      assert.equal(((await hijack.json()) as { error: string }).error, 'SESSION_OWNER_MISMATCH');

      // 4. Approval inbox & decision via HTTP
      const approvalsPort = ws.kernel.requirePort<ApprovalsPort>(APPROVALS_PORT);
      const aliceCtx = ws.kernel.createContext({ tenantId: 'tenant-a', actorId: 'alice', taskId: created.task.id });
      const reqApr = await approvalsPort.requestApproval(aliceCtx, {
        toolName: 'bank.send_payment',
        args: { to: 'vendor-9', amount: 120 },
        reason: 'Pay invoice 9',
      });

      const listRes = await fetch(`${url}/approvals?status=pending`, {
        headers: { authorization: 'Bearer tok-bob' },
      });
      assert.equal(listRes.status, 200);
      const listJson = (await listRes.json()) as { approvals: { id: string }[] };
      assert.equal(listJson.approvals.length, 1);
      assert.equal(listJson.approvals[0]?.id, reqApr.id);

      // Alice lacks approver role -> 403
      const aliceDecide = await fetch(`${url}/approvals/${reqApr.id}/decide`, {
        method: 'POST',
        headers: { authorization: 'Bearer tok-alice', 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'approved' }),
      });
      assert.equal(aliceDecide.status, 403);

      // Bob approves -> 200 with grantId
      const bobDecide = await fetch(`${url}/approvals/${reqApr.id}/decide`, {
        method: 'POST',
        headers: { authorization: 'Bearer tok-bob', 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'approved' }),
      });
      assert.equal(bobDecide.status, 200);
      const decidedJson = (await bobDecide.json()) as { approval: { status: string; grantId?: string } };
      assert.equal(decidedJson.approval.status, 'approved');
      assert.ok(decidedJson.approval.grantId);

      // 5. Audit verification via HTTP
      const verifyRes = await fetch(`${url}/audit/verify`, {
        headers: { authorization: 'Bearer tok-bob' },
      });
      assert.equal(verifyRes.status, 200);
      const verified = (await verifyRes.json()) as { verification: { valid: boolean; count: number } };
      assert.equal(verified.verification.valid, true);
      assert.ok(verified.verification.count >= 2);

      // review #95: the head is handed out as an anchor, and verification checks anchors given back.
      const anchorRes = await fetch(`${url}/audit/anchor`, { headers: { authorization: 'Bearer tok-bob' } });
      const { anchor } = (await anchorRes.json()) as { anchor: { tenantId: string; seq: number; hash: string } };
      assert.deepEqual([anchorRes.status, anchor.tenantId, anchor.seq], [200, 'tenant-a', verified.verification.count]);
      const verifyAt = (q: string) => fetch(`${url}/audit/verify?${q}`, { headers: { authorization: 'Bearer tok-bob' } });
      const anchored = (await (await verifyAt(`anchor=${anchor.seq}:${anchor.hash}`)).json()) as { verification: { valid: boolean } };
      assert.equal(anchored.verification.valid, true);
      const forged = (await (await verifyAt(`anchor=${anchor.seq}:${'0'.repeat(64)}`)).json()) as { verification: { valid: boolean } };
      assert.equal(forged.verification.valid, false);
      const malformed = await verifyAt('anchor=nope');
      assert.deepEqual([malformed.status, ((await malformed.json()) as { error: string }).error], [400, 'INVALID_ANCHOR']);

      // 6. HMAC-signed replay-checked webhook intake
      const rawWebhook = JSON.stringify({ prompt: 'Handle CRM lead #88', payload: { leadId: 88 } });
      const validSig = signWebhookPayload(webhookSecret, nowMs, rawWebhook, { source: 'crm', eventId: 'wh-88' });

      // Bad signature -> 401
      const badSigRes = await fetch(`${url}/webhooks/crm`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-neusym-timestamp': String(nowMs),
          'x-neusym-signature': 'sha256=' + '0'.repeat(64),
          'x-neusym-event-id': 'wh-1',
        },
        body: rawWebhook,
      });
      assert.equal(badSigRes.status, 401);

      // Expired timestamp (10 minutes old) -> 401
      const oldTs = nowMs - 600_000;
      const oldSig = signWebhookPayload(webhookSecret, oldTs, rawWebhook, { source: 'crm', eventId: 'wh-old' });
      const expiredRes = await fetch(`${url}/webhooks/crm`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-neusym-timestamp': String(oldTs),
          'x-neusym-signature': oldSig,
          'x-neusym-event-id': 'wh-old',
        },
        body: rawWebhook,
      });
      assert.equal(expiredRes.status, 401);

      // Valid signed webhook -> 202 accepted with taskId
      const okWebhook = await fetch(`${url}/webhooks/crm`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-neusym-timestamp': String(nowMs),
          'x-neusym-signature': validSig,
          'x-neusym-event-id': 'wh-88',
        },
        body: rawWebhook,
      });
      assert.equal(okWebhook.status, 202);
      const whJson = (await okWebhook.json()) as { accepted: boolean; taskId: string };
      assert.equal(whJson.accepted, true);
      assert.ok(whJson.taskId);

      // Replay of exact same eventId -> 409 WEBHOOK_REPLAY
      const replayRes = await fetch(`${url}/webhooks/crm`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-neusym-timestamp': String(nowMs),
          'x-neusym-signature': validSig,
          'x-neusym-event-id': 'wh-88',
        },
        body: rawWebhook,
      });
      assert.equal(replayRes.status, 409);
      assert.equal(((await replayRes.json()) as { error: string }).error, 'WEBHOOK_REPLAY');
    } finally {
      await srv.close();
      await ws.close();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });
  it('fires due timers before running pending work, so a task parked on a timer wakes and runs', async () => {
    const wsDir = mkdtempSync(join(tmpdir(), 'neusym-server-timers-'));
    writeFileSync(
      join(wsDir, 'workspace.json'),
      JSON.stringify({
        level: 'review',
        profile: 'test',
        kits: [
          '@neusym/kit-intake@0.1.0',
          '@neusym/kit-tasks@0.1.0',
          '@neusym/kit-harness@0.1.0',
          '@neusym/kit-tool-gateway@0.1.0',
          '@neusym/kit-secrets@0.1.0',
          '@neusym/kit-budget@0.1.0',
          '@neusym/kit-tenancy@0.1.0',
          '@neusym/kit-injection-guard@0.1.0',
          '@neusym/kit-observability@0.1.0',
          '@neusym/kit-worker-pool@0.1.0',
          '@neusym/kit-scheduler@0.1.0',
        ],
        grants: { systemStore: ['tenancy'], contextIssuer: ['worker-pool', 'scheduler'] },
      })
    );
    const ws = await openServerWorkspace(wsDir, {
      fallbackRoot: repoRoot,
      runtimeOverrides: { model: { turns: [{ text: 'checked again' }] }, vault: { env: {} } },
    });
    const srv = createOperatorServer({
      kernel: ws.kernel,
      tokens: { 'tok-op': { tenantId: 'tenant-a', actorId: 'op', roles: ['operator', 'client'] } },
    });
    try {
      const ctx = ws.kernel.createContext({ tenantId: 'tenant-a', actorId: 'op' });
      const tasks = ws.kernel.requirePort<TasksPort>(TASKS_PORT);
      const scheduler = ws.kernel.requirePort<SchedulerPort>(SCHEDULER_PORT);
      const task = await tasks.createTask(ctx, { prompt: 'check again later' });
      await tasks.transitionTask(ctx, task.id, 'running');
      const timer = await scheduler.scheduleTimer(ctx, { delayMs: 0, taskId: task.id });
      await tasks.transitionTask(ctx, task.id, 'waiting', { waitingFor: { kind: TIMER_SIGNAL_KIND, ref: timer.id } });

      const { url } = await srv.listen(0, '127.0.0.1');
      // Tenant B also has a due timer and queued task: Tenant A's run-pending must not touch Tenant B.
      const ctxB = ws.kernel.createContext({ tenantId: 'tenant-b', actorId: 'op-b' });
      const taskB = await tasks.createTask(ctxB, { prompt: 'tenant B work' });
      await tasks.transitionTask(ctxB, taskB.id, 'running');
      const timerB = await scheduler.scheduleTimer(ctxB, { delayMs: 0, taskId: taskB.id });
      await tasks.transitionTask(ctxB, taskB.id, 'waiting', { waitingFor: { kind: TIMER_SIGNAL_KIND, ref: timerB.id } });

      const res = await fetch(`${url}/workers/run-pending`, { method: 'POST', headers: { authorization: 'Bearer tok-op' } });
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        summary: { outcomes: { taskId: string; outcome: string }[] };
        timers?: { outcomes: { timerId: string; outcome: string }[] };
      };
      assert.deepEqual(body.timers?.outcomes.map((o) => [o.timerId, o.outcome]), [[timer.id, 'fired']]);
      assert.ok(body.summary.outcomes.some((o) => o.taskId === task.id && o.outcome === 'completed'));
      assert.equal((await tasks.getTask(ctx, task.id))?.status, 'completed');
      // Tenant B's timer and task remain untouched (still scheduled & waiting).
      assert.equal((await scheduler.getTimer(ctxB, timerB.id))?.status, 'scheduled');
      assert.equal((await tasks.getTask(ctxB, taskB.id))?.status, 'waiting');
    } finally {
      await srv.close();
      await ws.close();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('applies connectorConfigs and rejects unknown connector ids or invalid connector config on boot', async () => {
    const wsDir = mkdtempSync(join(tmpdir(), 'neusym-server-conn-'));
    try {
      cpSync(demoDir, wsDir, { recursive: true, filter: (src) => !src.includes('node_modules') && !src.includes('dist') });
      const wsPath = join(wsDir, 'workspace.json');
      const baseWs = JSON.parse(readFileSync(wsPath, 'utf8')) as Record<string, unknown>;

      writeFileSync(
        wsPath,
        JSON.stringify({ ...baseWs, connectorConfigs: { 'connector-demo': { simulateStaleData: true } } }, null, 2)
      );
      const ws = await openServerWorkspace(wsDir, { fallbackRoot: repoRoot });
      try {
        const ctx = ws.kernel.createContext({ tenantId: 'tenant-a', actorId: 'op' });
        const tools = ws.kernel.requirePort<ToolsPort>(TOOLS_PORT);
        const res = await tools.invoke(ctx, { toolName: 'demo_inspect', args: { itemId: 'item-1' } });
        assert.equal(res.status, 'quarantined');
        assert.equal(res.code, 'STALE_CONNECTOR_PAYLOAD');
      } finally {
        await ws.close();
      }

      writeFileSync(
        wsPath,
        JSON.stringify({ ...baseWs, connectorConfigs: { 'missing-conn': {} } }, null, 2)
      );
      await assert.rejects(
        () => openServerWorkspace(wsDir, { fallbackRoot: repoRoot }),
        /Config supplied for connector "missing-conn"/
      );

      writeFileSync(
        wsPath,
        JSON.stringify({ ...baseWs, connectorConfigs: { 'connector-demo': { badKey: 123 } } }, null, 2)
      );
      await assert.rejects(
        () => openServerWorkspace(wsDir, { fallbackRoot: repoRoot }),
        /unknown config key/i
      );
    } finally {
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('continuous workerLoop fires due timers and executes queued tasks without manual run-pending calls', async () => {
    const wsDir = mkdtempSync(join(tmpdir(), 'neusym-server-watch-'));
    writeFileSync(
      join(wsDir, 'workspace.json'),
      JSON.stringify({
        level: 'review',
        profile: 'test',
        kits: [
          '@neusym/kit-intake@0.1.0',
          '@neusym/kit-tasks@0.1.0',
          '@neusym/kit-harness@0.1.0',
          '@neusym/kit-tool-gateway@0.1.0',
          '@neusym/kit-secrets@0.1.0',
          '@neusym/kit-budget@0.1.0',
          '@neusym/kit-tenancy@0.1.0',
          '@neusym/kit-injection-guard@0.1.0',
          '@neusym/kit-observability@0.1.0',
          '@neusym/kit-worker-pool@0.1.0',
          '@neusym/kit-scheduler@0.1.0',
        ],
        grants: { systemStore: ['tenancy'], contextIssuer: ['worker-pool', 'scheduler'] },
      })
    );
    const ws = await openServerWorkspace(wsDir, {
      fallbackRoot: repoRoot,
      runtimeOverrides: { model: { turns: [{ text: 'processed automatically' }] }, vault: { env: {} } },
    });
    const srv = createOperatorServer({
      kernel: ws.kernel,
      tokens: { 'tok-op': { tenantId: 'tenant-a', actorId: 'op', roles: ['operator', 'client'] } },
      workerLoop: { enabled: true, intervalMs: 25 },
    });
    try {
      const ctx = ws.kernel.createContext({ tenantId: 'tenant-a', actorId: 'op' });
      const tasks = ws.kernel.requirePort<TasksPort>(TASKS_PORT);
      const scheduler = ws.kernel.requirePort<SchedulerPort>(SCHEDULER_PORT);
      const task = await tasks.createTask(ctx, { prompt: 'background check' });
      await tasks.transitionTask(ctx, task.id, 'running');
      const timer = await scheduler.scheduleTimer(ctx, { delayMs: 0, taskId: task.id });
      await tasks.transitionTask(ctx, task.id, 'waiting', { waitingFor: { kind: TIMER_SIGNAL_KIND, ref: timer.id } });

      await srv.listen(0, '127.0.0.1');
      const deadline = Date.now() + 3_000;
      let latest = await tasks.getTask(ctx, task.id);
      while (latest?.status !== 'completed' && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
        latest = await tasks.getTask(ctx, task.id);
      }
      assert.equal(latest?.status, 'completed');
      assert.equal(latest?.output, 'processed automatically');
    } finally {
      await srv.close();
      await ws.close();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('answers 202 with a run handle when a run outlasts syncRunWaitMs, and keeps the kernel leased until it ends', async () => {
    const wsDir = mkdtempSync(join(tmpdir(), 'neusym-server-sync-wait-'));
    writeFileSync(
      join(wsDir, 'workspace.json'),
      JSON.stringify({
        level: 'review',
        profile: 'test',
        kits: ['intake', 'tasks', 'harness', 'tool-gateway', 'secrets', 'budget', 'tenancy', 'injection-guard'].map(
          (id) => `@neusym/kit-${id}@0.1.0`
        ),
        grants: { systemStore: ['tenancy'] },
      })
    );
    // The first run's model call waits for the test; the second answers at once.
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    const ws = await openServerWorkspace(wsDir, {
      fallbackRoot: repoRoot,
      runtimeOverrides: {
        model: {
          turns: [
            async () => {
              await answered;
              return { modelId: 'scripted', text: 'slow answer', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'stop' };
            },
            { text: 'quick answer' },
          ],
        },
        vault: { env: {} },
      },
    });
    let leased = 0;
    const workspace = {
      kernel: ws.kernel,
      acquire: () => {
        leased++;
        let released = false;
        return {
          kernel: ws.kernel,
          release: () => {
            if (!released) leased--;
            released = true;
          },
        };
      },
    };
    const srv = createOperatorServer({
      kernel: ws.kernel,
      workspace,
      syncRunWaitMs: 100,
      tokens: { 'tok-op': { tenantId: 'tenant-a', actorId: 'op', roles: ['operator'] } },
    });
    const auth = { authorization: 'Bearer tok-op', 'content-type': 'application/json' };
    try {
      const { url } = await srv.listen(0, '127.0.0.1');
      const slow = await fetch(`${url}/tasks`, { method: 'POST', headers: auth, body: JSON.stringify({ prompt: 'slow', run: true }) });
      assert.equal(slow.status, 202);
      const going = (await slow.json()) as {
        task: { id: string; status: string; activeRunId?: string };
        sessionId: string;
        run: { taskId: string; status: string; runId?: string };
      };
      assert.equal(slow.headers.get('location'), `/tasks/${going.task.id}`);
      assert.equal(going.task.status, 'running');
      assert.ok(going.sessionId.startsWith('sess_'));
      assert.deepEqual(going.run, { taskId: going.task.id, status: 'running', runId: going.task.activeRunId });
      assert.equal(leased, 1, 'the request answered, but its run still holds the kernel');

      answer();
      const deadline = Date.now() + 3_000;
      let task = going.task;
      while (task.status === 'running' && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
        task = ((await (await fetch(`${url}/tasks/${going.task.id}`, { headers: auth })).json()) as { task: typeof task }).task;
      }
      assert.equal(task.status, 'completed');
      while (leased > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
      assert.equal(leased, 0, 'the lease ends with the run');

      // A run that ends within the wait is answered as before.
      const quick = await fetch(`${url}/tasks`, { method: 'POST', headers: auth, body: JSON.stringify({ prompt: 'quick', run: true }) });
      assert.equal(quick.status, 201);
      assert.equal(((await quick.json()) as { task: { status: string } }).task.status, 'completed');
    } finally {
      await srv.close();
      await ws.close();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('authenticates Bearer requests through @neusym/driver-identity-local-token (identity@1)', async () => {
    const wsDir = createTempCommitWorkspace();
    const ws = await openServerWorkspace(wsDir, { fallbackRoot: repoRoot });
    const identity = createLocalTokenIdentityDriver({
      tokens: {
        'id-tok-1': {
          tenantId: 'tenant-id',
          actorId: 'svc-1',
          roles: ['operator'],
        },
      },
    });
    const srv = createOperatorServer({
      kernel: ws.kernel,
      identity,
      clock: ws.clock,
      ids: ws.ids,
    });
    try {
      const { url } = await srv.listen(0, '127.0.0.1');
      const denied = await fetch(`${url}/tasks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer wrong' },
        body: JSON.stringify({ prompt: 'Hello' }),
      });
      assert.equal(denied.status, 401);

      const allowed = await fetch(`${url}/tasks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer id-tok-1' },
        body: JSON.stringify({ prompt: 'Hello via identity' }),
      });
      assert.equal(allowed.status, 201);
      const body = (await allowed.json()) as { task: { tenantId: string; actorId?: string }; sessionId: string };
      assert.equal(body.task.tenantId, 'tenant-id');
      assert.equal(body.task.actorId, 'svc-1');
      assert.ok(body.sessionId.length > 0);
    } finally {
      await srv.close();
      await ws.close();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('serves read-only workspace cockpit routes (GET /workspace, ?format=html, GET /workspace/runs/:id) and 503 when unplugged', async () => {
    const wsUnplugged = createTempCommitWorkspace();
    const openedUnplugged = await openServerWorkspace(wsUnplugged, { fallbackRoot: repoRoot });
    const srvUnplugged = createOperatorServer({
      kernel: openedUnplugged.kernel,
      tokens: { 'tok-op': { tenantId: 'tenant-a', actorId: 'op', roles: ['operator'] } },
      clock: openedUnplugged.clock,
      ids: openedUnplugged.ids,
    });
    try {
      const { url } = await srvUnplugged.listen(0, '127.0.0.1');
      const unavail = await fetch(`${url}/workspace`, {
        headers: { authorization: 'Bearer tok-op' },
      });
      assert.equal(unavail.status, 503);
      const errBody = (await unavail.json()) as { error: string };
      assert.equal(errBody.error, 'PORT_UNAVAILABLE');
    } finally {
      await srvUnplugged.close();
      await openedUnplugged.close();
      rmSync(wsUnplugged, { recursive: true, force: true });
    }

    const wsWithUi = mkdtempSync(join(tmpdir(), 'neusym-server-ui-'));
    writeFileSync(
      join(wsWithUi, 'workspace.json'),
      JSON.stringify(
        {
          level: 'review',
          profile: 'test',
          kits: [
            '@neusym/kit-intake@0.1.0',
            '@neusym/kit-tasks@0.1.0',
            '@neusym/kit-harness@0.1.0',
            '@neusym/kit-tool-gateway@0.1.0',
            '@neusym/kit-secrets@0.1.0',
            '@neusym/kit-budget@0.1.0',
            '@neusym/kit-tenancy@0.1.0',
            '@neusym/kit-injection-guard@0.1.0',
            '@neusym/kit-observability@0.1.0',
            '@neusym/kit-diagnostics@0.1.0',
            '@neusym/kit-workspace-ui@0.1.0',
          ],
          grants: { systemStore: ['tenancy'] },
        },
        null,
        2
      )
    );

    const ws = await openServerWorkspace(wsWithUi, {
      fallbackRoot: repoRoot,
      runtimeOverrides: { model: { turns: [{ text: 'cockpit ok' }] }, vault: { env: {} } },
    });
    const srv = createOperatorServer({
      kernel: ws.kernel,
      tokens: { 'tok-op': { tenantId: 'tenant-a', actorId: 'op', roles: ['operator'] } },
      clock: ws.clock,
      ids: ws.ids,
    });
    try {
      const { url } = await srv.listen(0, '127.0.0.1');
      const created = await fetch(`${url}/tasks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer tok-op' },
        body: JSON.stringify({ prompt: 'Inspect deployment <safe>' }),
      });
      assert.equal(created.status, 201);
      const { task } = (await created.json()) as { task: { id: string } };

      const ran = await fetch(`${url}/tasks/${task.id}/run`, {
        method: 'POST',
        headers: { authorization: 'Bearer tok-op' },
      });
      assert.equal(ran.status, 200);
      const runRes = (await ran.json()) as { task: { activeRunId: string; status: string } };
      assert.equal(runRes.task.status, 'completed');

      const snapResp = await fetch(`${url}/workspace`, {
        headers: { authorization: 'Bearer tok-op' },
      });
      assert.equal(snapResp.status, 200);
      const snap = (await snapResp.json()) as {
        counts: { tasks: number; runs: number };
        tasks: { id: string }[];
      };
      assert.equal(snap.counts.tasks, 1);
      assert.equal(snap.counts.runs, 1);
      assert.equal(snap.tasks[0]?.id, task.id);

      const htmlResp = await fetch(`${url}/workspace?format=html`, {
        headers: { authorization: 'Bearer tok-op' },
      });
      assert.equal(htmlResp.status, 200);
      assert.match(htmlResp.headers.get('content-type') ?? '', /^text\/html/);
      // The snapshot's own CSP replaces the default one (inline styles only, still no scripts).
      assert.equal(
        htmlResp.headers.get('content-security-policy'),
        "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'"
      );
      const html = await htmlResp.text();
      assert.ok(html.includes('Inspect deployment &lt;safe&gt;'));

      const runResp = await fetch(`${url}/workspace/runs/${runRes.task.activeRunId}`, {
        headers: { authorization: 'Bearer tok-op' },
      });
      assert.equal(runResp.status, 200);
      const runView = (await runResp.json()) as { runId: string; spans: unknown[]; activity: unknown[] };
      assert.equal(runView.runId, runRes.task.activeRunId);
      assert.ok(runView.spans.length >= 1);
      assert.ok(runView.activity.length >= 1);

      const missingRun = await fetch(`${url}/workspace/runs/nonexistent-run`, {
        headers: { authorization: 'Bearer tok-op' },
      });
      assert.equal(missingRun.status, 404);
      const missingJson = (await missingRun.json()) as { error: string };
      assert.equal(missingJson.error, 'RUN_NOT_FOUND');
    } finally {
      await srv.close();
      await ws.close();
      rmSync(wsWithUi, { recursive: true, force: true });
    }
  });

  it('review #21: sessions are unguessable, and one tenant cannot evict another tenant\'s session owners', async () => {
    const wsDir = createTempCommitWorkspace();
    const ws = await openServerWorkspace(wsDir, {
      fallbackRoot: repoRoot,
      runtimeOverrides: { model: { turns: [] }, vault: { env: {} } },
    });
    const srv = createOperatorServer({
      kernel: ws.kernel,
      maxTrackedSessionsPerTenant: 2,
      tokens: {
        'tok-bob': { tenantId: 'tenant-b', actorId: 'bob', roles: ['client'] },
        'tok-eve': { tenantId: 'tenant-b', actorId: 'eve', roles: ['client'] },
        'tok-noisy': { tenantId: 'tenant-a', actorId: 'noisy', roles: ['client'] },
      },
    });
    try {
      const { url } = await srv.listen(0, '127.0.0.1');
      const create = (token: string, sessionId?: string) =>
        fetch(`${url}/tasks`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ prompt: 'p', ...(sessionId !== undefined ? { sessionId } : {}) }),
        });

      const bobs = (await (await create('tok-bob')).json()) as { sessionId: string };
      assert.match(bobs.sessionId, /^sess_[0-9a-f]{32}$/);
      // Another tenant mints more sessions than its cap.
      for (let n = 0; n < 5; n++) assert.equal((await create('tok-noisy')).status, 201);
      // Bob's binding survived: Eve, in Bob's tenant, still cannot take the session over.
      const hijack = await create('tok-eve', bobs.sessionId);
      assert.equal(hijack.status, 403);
      assert.equal(((await hijack.json()) as { error: string }).error, 'SESSION_OWNER_MISMATCH');
    } finally {
      await srv.close();
      await ws.close();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('§7 #17: a restarted server, or one that let a binding go, still knows who owns a session', async () => {
    const wsDir = createTempCommitWorkspace();
    const ws = await openServerWorkspace(wsDir, {
      fallbackRoot: repoRoot,
      runtimeOverrides: { model: { turns: [] }, vault: { env: {} } },
    });
    const tokens = {
      'tok-bob': { tenantId: 'tenant-b', actorId: 'bob', roles: ['client'] as const },
      'tok-eve': { tenantId: 'tenant-b', actorId: 'eve', roles: ['client'] as const },
    };
    const create = (url: string, token: string, sessionId?: string) =>
      fetch(`${url}/tasks`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'p', ...(sessionId !== undefined ? { sessionId } : {}) }),
      });
    let bobs: { sessionId: string };
    // The first server process: Bob starts a session, then the process goes away.
    const first = createOperatorServer({ kernel: ws.kernel, tokens: { ...tokens } });
    try {
      const { url } = await first.listen(0, '127.0.0.1');
      bobs = (await (await create(url, 'tok-bob')).json()) as { sessionId: string };
    } finally {
      await first.close();
    }
    // A new process over the same store remembers no binding, and only keeps one per tenant.
    const second = createOperatorServer({ kernel: ws.kernel, tokens: { ...tokens }, maxTrackedSessionsPerTenant: 1 });
    try {
      const { url } = await second.listen(0, '127.0.0.1');
      const hijack = await create(url, 'tok-eve', bobs.sessionId);
      assert.equal(hijack.status, 403);
      assert.equal(((await hijack.json()) as { error: string }).error, 'SESSION_OWNER_MISMATCH');
      assert.equal((await create(url, 'tok-bob', bobs.sessionId)).status, 201);
      // Bob's next session pushes the first out of memory; the log still names him its owner.
      assert.equal((await create(url, 'tok-bob')).status, 201);
      const afterEviction = await create(url, 'tok-eve', bobs.sessionId);
      assert.equal(afterEviction.status, 403);
      // A session nobody has used yet is free to bind.
      assert.equal((await create(url, 'tok-eve', 'sess_eves_own')).status, 201);
    } finally {
      await second.close();
      await ws.close();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('review #37: a webhook source that no signed request could reach is refused at startup', () => {
    const kernel = {} as Parameters<typeof createOperatorServer>[0]['kernel'];
    for (const source of ['github.prod', '', 'a/b']) {
      assert.throws(
        () => createOperatorServer({ kernel, webhooks: { [source]: { secret: 's', tenantId: 't1', producerToken: 'p' } } }),
        /must be a non-empty path segment/,
        `source "${source}"`
      );
    }
  });

  it('serves the public agent card of the tenant it is told to, and refuses to guess one', async () => {
    const asked: string[] = [];
    const a2a = {
      getAgentCard: async (ctx: { tenantId: string }) => {
        asked.push(ctx.tenantId);
        return { protocolVersion: '1.0', name: `card of ${ctx.tenantId}` };
      },
    };
    const kernel = {
      getPort: (port: string) => (port === A2A_PORT ? a2a : undefined),
      createContext: (input: { tenantId: string; actorId: string }) => ({ tenantId: input.tenantId, actorId: input.actorId }),
    } as unknown as Parameters<typeof createOperatorServer>[0]['kernel'];
    // No tenant named: the server never picks one ("default" may be some customer's tenant).
    assert.throws(() => createOperatorServer({ kernel, exposePublicAgentCard: true }), /publicAgentCardTenantId/);
    assert.throws(() => createOperatorServer({ kernel, exposePublicAgentCard: true, publicAgentCardTenantId: ' ' }), /publicAgentCardTenantId/);

    const srv = createOperatorServer({ kernel, exposePublicAgentCard: true, publicAgentCardTenantId: 'acme' });
    const { url } = await srv.listen(0, '127.0.0.1');
    try {
      const res = await fetch(`${url}/.well-known/agent-card.json`);
      assert.equal(res.status, 200);
      assert.equal(((await res.json()) as { name: string }).name, 'card of acme');
      assert.deepEqual(asked, ['acme']);
    } finally {
      await srv.close();
    }
  });

  it('never echoes why a reload or an event route registration failed, except a route the kit refused', async () => {
    const leaky = (message: string, code?: string) => Object.assign(new Error(message), code !== undefined ? { code } : {});
    let failNext: Error = leaky('route x');
    const router = {
      registerRoute: async () => {
        throw failNext;
      },
    };
    const kernel = {
      getPort: (port: string) => (port === EVENT_ROUTER_PORT ? router : undefined),
      createContext: (input: { tenantId: string; actorId?: string }) => ({ ...input, traceId: 'tr-1' }),
    } as unknown as Parameters<typeof createOperatorServer>[0]['kernel'];
    const internal: unknown[] = [];
    const srv = createOperatorServer({
      kernel,
      tokens: { admin: { tenantId: 't1', actorId: 'ops', roles: ['operator', 'platform_admin'] } },
      reloadWorkspace: async () => {
        throw leaky("Cannot find package '@acme/kit-secret-sauce' imported from /srv/neusym/envs/acme/workspace.json");
      },
      onInternalError: (err) => internal.push(err),
    });
    const { url } = await srv.listen(0, '127.0.0.1');
    const post = async (path: string, body?: unknown) => {
      const res = await fetch(`${url}${path}`, {
        method: 'POST',
        headers: { authorization: 'Bearer admin', 'content-type': 'application/json' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, body: (await res.json()) as { error: string; message: string } };
    };
    const route = { id: 'r1', description: 'd', mode: 'rule', on: 'x.happened', target: { promptTemplate: 'p' } };
    try {
      const reload = await post('/admin/reload');
      assert.deepEqual([reload.status, reload.body.error], [400, 'RELOAD_FAILED']);
      assert.doesNotMatch(reload.body.message, /srv|acme|secret-sauce/);

      // The store failing under the registration: a 500 the client learns nothing from.
      failNext = leaky('SQLITE_CANTOPEN: unable to open database file /srv/neusym/tenants/t1/state.db', 'ERR_SQLITE_ERROR');
      const storeDown = await post('/event-routes', route);
      assert.deepEqual([storeDown.status, storeDown.body.error, storeDown.body.message], [500, 'INTERNAL_ERROR', 'Internal server error.']);
      assert.equal(internal.length, 1);
      assert.match((internal[0] as Error).message, /SQLITE_CANTOPEN/);

      // A failure with no code at all is no route refusal either.
      failNext = leaky('connect ECONNREFUSED 10.0.0.7:5432');
      const uncoded = await post('/event-routes', route);
      assert.deepEqual([uncoded.status, uncoded.body.message], [500, 'Internal server error.']);

      // A route the kit refused keeps its reason: the operator's own input, and how to fix it.
      failNext = leaky('event-router: route "r1" must declare "on" or a non-empty "onAny" list.', 'INVALID_EVENT_ROUTE');
      const refused = await post('/event-routes', route);
      assert.deepEqual([refused.status, refused.body.error], [400, 'INVALID_EVENT_ROUTE']);
      assert.match(refused.body.message, /must declare "on"/);
    } finally {
      await srv.close();
    }
  });

  it('review #21: a failed request never unbinds a session another request already used', async () => {
    const wsDir = createTempCommitWorkspace();
    const ws = await openServerWorkspace(wsDir, {
      fallbackRoot: repoRoot,
      runtimeOverrides: { model: { turns: [] }, vault: { env: {} } },
    });
    // Bob's first request creates the session's binding, then fails after his second succeeded.
    let failSlow!: () => void;
    const slowFailure = new Promise<void>((resolve) => (failSlow = resolve));
    let slowBound!: () => void;
    const slowStarted = new Promise<void>((resolve) => (slowBound = resolve));
    // POST /tasks admits through intake@1 when it is loaded, as here: its admission is what fails.
    const realIntake = ws.kernel.requirePort<IntakePort>(INTAKE_PORT);
    const intake = new Proxy(realIntake, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver) as unknown;
        if (prop !== 'admit') return typeof value === 'function' ? value.bind(target) : value;
        return async (ctx: Parameters<IntakePort['admit']>[0], trigger: Parameters<IntakePort['admit']>[1]) => {
          if (trigger.prompt === 'slow-fail') {
            slowBound();
            await slowFailure;
            throw new Error('task store unavailable');
          }
          return target.admit(ctx, trigger);
        };
      },
    });
    const kernel = new Proxy(ws.kernel, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver) as unknown;
        if (prop === 'getPort' || prop === 'requirePort') {
          return (port: string) => (port === INTAKE_PORT ? intake : (value as (p: string) => unknown).call(target, port));
        }
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const srv = createOperatorServer({
      kernel,
      tokens: {
        'tok-bob': { tenantId: 'tenant-b', actorId: 'bob', roles: ['client'] },
        'tok-eve': { tenantId: 'tenant-b', actorId: 'eve', roles: ['client'] },
      },
    });
    try {
      const { url } = await srv.listen(0, '127.0.0.1');
      const create = (token: string, prompt: string) =>
        fetch(`${url}/tasks`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ prompt, sessionId: 'sess_shared' }),
        });
      const first = create('tok-bob', 'slow-fail');
      // The first request has bound the session (it is creating its task) before the second arrives.
      await slowStarted;
      assert.equal((await create('tok-bob', 'p')).status, 201);
      failSlow();
      assert.equal((await first).status >= 500, true);
      const hijack = await create('tok-eve', 'p');
      assert.equal(hijack.status, 403);
      assert.equal(((await hijack.json()) as { error: string }).error, 'SESSION_OWNER_MISMATCH');
    } finally {
      await srv.close();
      await ws.close();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('openServerWorkspace loads identity@1 automatically when bound in profile, delegates webhooks to identity.verifyWebhook, and maps OIDC outages to 503', async () => {
    const wsDir = createTempCommitWorkspace();
    let nowMs = 1_750_000_000_000;
    const fakeClock = { nowMs: () => nowMs, nowIso: () => new Date(nowMs).toISOString() };
    const ws = await openServerWorkspace(wsDir, {
      fallbackRoot: repoRoot,
      clock: fakeClock,
      runtimeOverrides: {
        identity: {
          tokens: {
            'profile-tok': { tenantId: 'tenant-id', actorId: 'oidc-op', roles: ['operator'] },
          },
          webhooks: {
            stripe: { secret: 'whsec_from_identity', tenantId: 'tenant-id', actorId: 'stripe-hook' },
          },
        },
        model: { turns: [{ text: 'ok' }] },
        vault: { env: {} },
      },
    });
    // identity@1 is loaded on kernel even though no kit requires it (no resilience kit loaded).
    assert.ok(ws.kernel.getPort<IdentityDriver>(IDENTITY_PORT), 'expected openServerWorkspace to load identity@1');

    const intake = ws.kernel.requirePort<IntakePort>(INTAKE_PORT);
    await intake.registerTrustedProducer(ws.kernel.createContext({ tenantId: 'tenant-id' }), 'stripe', 'prod_stripe');

    const srv = createOperatorServer({
      kernel: ws.kernel,
      clock: fakeClock,
      // No static tokens and no inline webhook secret: both delegate to kernel's identity@1 driver.
      webhooks: {
        stripe: { tenantId: 'tenant-id', producerToken: 'prod_stripe' },
      },
    });
    try {
      const { url } = await srv.listen(0, '127.0.0.1');

      const taskRes = await fetch(`${url}/tasks`, {
        method: 'POST',
        headers: { authorization: 'Bearer profile-tok', 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'Hello via auto-loaded identity@1' }),
      });
      assert.equal(taskRes.status, 201);

      const rawBody = JSON.stringify({ payload: { chargeId: 'ch_1' } });
      const sig = signWebhookPayload('whsec_from_identity', nowMs, rawBody, { source: 'stripe', eventId: 'evt_1' });
      const whOk = await fetch(`${url}/webhooks/stripe`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-neusym-timestamp': String(nowMs),
          'x-neusym-signature': sig,
          'x-neusym-event-id': 'evt_1',
        },
        body: rawBody,
      });
      assert.equal(whOk.status, 202);

      const whReplay = await fetch(`${url}/webhooks/stripe`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-neusym-timestamp': String(nowMs),
          'x-neusym-signature': sig,
          'x-neusym-event-id': 'evt_1',
        },
        body: rawBody,
      });
      assert.equal(whReplay.status, 409);
      assert.equal(((await whReplay.json()) as { error: string }).error, 'WEBHOOK_REPLAY');
    } finally {
      await srv.close();
      await ws.close();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('exposes target-state readings on GET /approvals/:id and GET /approvals/:id/target-state so bound commit approvals work over HTTP', async () => {
    const wsDir = createTempCommitWorkspace();
    const ws = await openServerWorkspace(wsDir, {
      fallbackRoot: repoRoot,
      runtimeOverrides: { model: { turns: [{ text: 'ok' }] }, vault: { env: {} } },
    });
    const tools = ws.kernel.requirePort<ToolsPort>(TOOLS_PORT);
    let invoiceState = { invoiceId: 'INV-42', amount: 250, status: 'unpaid' };
    tools.registerTool({
      name: 'billing.pay_invoice',
      description: 'Pays an invoice.',
      effect: 'commit',
      inputSchema: {
        type: 'object',
        required: ['invoiceId'],
        properties: { invoiceId: { type: 'string' } },
      },
      readTargetState: () => ({ ...invoiceState }),
      execute: () => ({ data: { paid: true }, untrusted: false }),
    });

    const srv = createOperatorServer({
      kernel: ws.kernel,
      tokens: {
        'tok-alice': { tenantId: 'tenant-a', actorId: 'alice', roles: ['client'] },
        'tok-bob': { tenantId: 'tenant-a', actorId: 'bob', roles: ['approver', 'operator'] },
      },
    });
    try {
      const { url } = await srv.listen(0, '127.0.0.1');
      const aliceCtx = ws.kernel.createContext({ tenantId: 'tenant-a', actorId: 'alice' });
      const invokeRes = await tools.invoke(aliceCtx, {
        toolName: 'billing.pay_invoice',
        args: { invoiceId: 'INV-42' },
      });
      assert.equal(invokeRes.status, 'require_approval');
      const approvalId = invokeRes.wait?.ref;
      assert.ok(approvalId);

      // Client cannot inspect target state
      const clientDenied = await fetch(`${url}/approvals/${approvalId}/target-state`, {
        headers: { authorization: 'Bearer tok-alice' },
      });
      assert.equal(clientDenied.status, 403);

      // Approver reads GET /approvals/:id -> includes targetState reading and hash
      const getRes = await fetch(`${url}/approvals/${approvalId}`, {
        headers: { authorization: 'Bearer tok-bob' },
      });
      assert.equal(getRes.status, 200);
      const getJson = (await getRes.json()) as {
        approval: { id: string; targetStateHash?: string };
        targetState?: { state: { invoiceId: string; amount: number }; hash: string; changed: boolean };
      };
      assert.ok(getJson.approval.targetStateHash);
      assert.ok(getJson.targetState);
      assert.equal(getJson.targetState.state.invoiceId, 'INV-42');
      assert.equal(getJson.targetState.state.amount, 250);
      assert.equal(getJson.targetState.hash, getJson.approval.targetStateHash);
      assert.equal(getJson.targetState.changed, false);

      // Dedicated GET /approvals/:id/target-state matches
      const tsRes = await fetch(`${url}/approvals/${approvalId}/target-state`, {
        headers: { authorization: 'Bearer tok-bob' },
      });
      assert.equal(tsRes.status, 200);
      const tsJson = (await tsRes.json()) as {
        approvalId: string;
        expectedHash: string;
        targetState: { hash: string; changed: boolean };
      };
      assert.equal(tsJson.approvalId, approvalId);
      assert.equal(tsJson.targetState.hash, tsJson.expectedHash);
      assert.equal(tsJson.targetState.changed, false);

      // Approve with matching currentTargetStateHash -> 200 approved with grantId
      const decideOk = await fetch(`${url}/approvals/${approvalId}/decide`, {
        method: 'POST',
        headers: { authorization: 'Bearer tok-bob', 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'approved', currentTargetStateHash: tsJson.targetState.hash }),
      });
      assert.equal(decideOk.status, 200);
      const okJson = (await decideOk.json()) as { approval: { status: string; grantId?: string } };
      assert.equal(okJson.approval.status, 'approved');
      assert.ok(okJson.approval.grantId);

      // Open a second bound approval, mutate target state before decision -> changed: true and 409 APPROVAL_TARGET_STATE_CHANGED
      const invokeRes2 = await tools.invoke(aliceCtx, {
        toolName: 'billing.pay_invoice',
        args: { invoiceId: 'INV-43' },
      });
      assert.equal(invokeRes2.status, 'require_approval');
      const approvalId2 = invokeRes2.wait?.ref;
      assert.ok(approvalId2);

      invoiceState = { invoiceId: 'INV-43', amount: 999, status: 'unpaid' };
      const changedRes = await fetch(`${url}/approvals/${approvalId2}/target-state`, {
        headers: { authorization: 'Bearer tok-bob' },
      });
      const changedJson = (await changedRes.json()) as { targetState: { hash: string; changed: boolean } };
      assert.equal(changedJson.targetState.changed, true);

      const decideStale = await fetch(`${url}/approvals/${approvalId2}/decide`, {
        method: 'POST',
        headers: { authorization: 'Bearer tok-bob', 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'approved', currentTargetStateHash: changedJson.targetState.hash }),
      });
      assert.equal(decideStale.status, 409);
      assert.equal(((await decideStale.json()) as { error: string }).error, 'APPROVAL_TARGET_STATE_CHANGED');

      // The server reads the target itself: echoing the hash stored at request time (what an
      // approver who never looked would send) does not approve a target that has since changed.
      invoiceState = { invoiceId: 'INV-44', amount: 10, status: 'unpaid' };
      const invokeRes3 = await tools.invoke(aliceCtx, { toolName: 'billing.pay_invoice', args: { invoiceId: 'INV-44' } });
      const approvalId3 = invokeRes3.wait!.ref;
      const stored3 = ((await (await fetch(`${url}/approvals/${approvalId3}`, { headers: { authorization: 'Bearer tok-bob' } })).json()) as {
        approval: { targetStateHash: string };
      }).approval.targetStateHash;
      invoiceState = { invoiceId: 'INV-44', amount: 10_000, status: 'unpaid' };
      const echoed = await fetch(`${url}/approvals/${approvalId3}/decide`, {
        method: 'POST',
        headers: { authorization: 'Bearer tok-bob', 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'approved', currentTargetStateHash: stored3 }),
      });
      assert.equal(echoed.status, 409);
      assert.equal(((await echoed.json()) as { error: string }).error, 'APPROVAL_TARGET_STATE_CHANGED');
      const after3 = (await (await fetch(`${url}/approvals/${approvalId3}`, { headers: { authorization: 'Bearer tok-bob' } })).json()) as {
        approval: { status: string };
      };
      assert.equal(after3.approval.status, 'stale');

      // A hash of some other state is refused without touching the request; with none, the
      // server's own reading decides.
      const invokeRes4 = await tools.invoke(aliceCtx, { toolName: 'billing.pay_invoice', args: { invoiceId: 'INV-44' } });
      const approvalId4 = invokeRes4.wait!.ref;
      const wrongShown = await fetch(`${url}/approvals/${approvalId4}/decide`, {
        method: 'POST',
        headers: { authorization: 'Bearer tok-bob', 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'approved', currentTargetStateHash: 'f'.repeat(64) }),
      });
      assert.equal(wrongShown.status, 409);
      const pending4 = (await (await fetch(`${url}/approvals/${approvalId4}`, { headers: { authorization: 'Bearer tok-bob' } })).json()) as {
        approval: { status: string };
      };
      assert.equal(pending4.approval.status, 'pending');
      const serverRead = await fetch(`${url}/approvals/${approvalId4}/decide`, {
        method: 'POST',
        headers: { authorization: 'Bearer tok-bob', 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'approved' }),
      });
      assert.equal(serverRead.status, 200);
    } finally {
      await srv.close();
      await ws.close();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('shows held-out replay tasks (shadow mode) to operators only, in listings and by id', async () => {
    const wsDir = createTempCommitWorkspace();
    const ws = await openServerWorkspace(wsDir, {
      fallbackRoot: repoRoot,
      runtimeOverrides: { model: { turns: [{ text: 'ok' }] }, vault: { env: {} } },
    });
    const tasks = ws.kernel.requirePort<TasksPort>(TASKS_PORT);
    const shadow = await tasks.createTask(ws.kernel.createContext({ tenantId: 'tenant-a', actorId: 'alice', mode: 'shadow' }), {
      prompt: 'Held-out case: what is the refund window?',
    });
    const live = await tasks.createTask(ws.kernel.createContext({ tenantId: 'tenant-a', actorId: 'alice' }), { prompt: 'Live work' });
    const srv = createOperatorServer({
      kernel: ws.kernel,
      tokens: {
        'tok-alice': { tenantId: 'tenant-a', actorId: 'alice', roles: ['client'] },
        'tok-approver': { tenantId: 'tenant-a', actorId: 'carol', roles: ['approver'] },
        'tok-op': { tenantId: 'tenant-a', actorId: 'ops', roles: ['operator'] },
      },
    });
    try {
      const { url } = await srv.listen(0, '127.0.0.1');
      const ids = async (token: string, query = '') =>
        ((await (await fetch(`${url}/tasks${query}`, { headers: { authorization: `Bearer ${token}` } })).json()) as {
          tasks: Array<{ id: string }>;
        }).tasks.map((t) => t.id);
      assert.deepEqual(await ids('tok-alice', '?includeShadow=true'), [live.id], 'a client never lists them');
      assert.deepEqual(await ids('tok-approver', '?includeShadow=true'), [live.id], 'nor does an approver');
      assert.deepEqual(await ids('tok-op'), [live.id], 'not listed by default');
      assert.deepEqual((await ids('tok-op', '?includeShadow=true')).sort(), [live.id, shadow.id].sort());
      const byId = (token: string) => fetch(`${url}/tasks/${shadow.id}`, { headers: { authorization: `Bearer ${token}` } });
      assert.equal((await byId('tok-alice')).status, 404, 'its own actor cannot read it either');
      assert.equal((await byId('tok-op')).status, 200);
    } finally {
      await srv.close();
      await ws.close();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('the worker loop sweeps a tenant only the store names after a restart, one known through OIDC once it authenticates, and keeps sweeping others when one fails', async () => {
    const wsDir = createTempCommitWorkspace();
    const ws = await openServerWorkspace(wsDir, {
      fallbackRoot: repoRoot,
      runtimeOverrides: { model: { turns: [{ text: 'ok' }] }, vault: { env: {} } },
    });
    const tools = ws.kernel.requirePort<ToolsPort>(TOOLS_PORT);
    let probes = 0;
    tools.registerTool({
      name: 'erp.post',
      description: 'Posts to the ERP',
      effect: 'execute',
      inputSchema: { type: 'object', properties: {} },
      execute: () => ({ data: {} }),
      probeOperation: () => {
        probes++;
        return { status: 'CONFIRMED', data: { posted: true } };
      },
    });
    // An ambiguous write left UNKNOWN in a tenant no static token, webhook or request names: what a
    // server finds after a restart in an OIDC-only deployment.
    const tenantCtx = ws.kernel.createContext({ tenantId: 'tenant-oidc', actorId: 'agent' });
    await assert.rejects(
      ws.kernel.runIntercepts(POINT_ACTION_EXECUTE, tenantCtx, { toolName: 'erp.post', effect: 'execute', args: {}, opKey: 'erp-1' }, async () => {
        throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      })
    );
    const operations = ws.kernel.requirePort<OperationsPort>(OPERATIONS_PORT);
    assert.equal((await operations.getByOpKey(tenantCtx, 'erp-1'))?.status, 'UNKNOWN');

    const tickErrors: unknown[] = [];
    const srv = createOperatorServer({
      kernel: ws.kernel,
      workerLoop: { enabled: true, intervalMs: 20, onError: (err) => tickErrors.push(err) },
    });
    try {
      await srv.listen(0, '127.0.0.1');
      const deadline = Date.now() + 3_000;
      while ((await operations.getByOpKey(tenantCtx, 'erp-1'))?.status !== 'CONFIRMED' && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal((await operations.getByOpKey(tenantCtx, 'erp-1'))?.status, 'CONFIRMED', 'swept with no request naming its tenant');
      assert.equal(probes, 1);
      assert.deepEqual(tickErrors, []);
    } finally {
      await srv.close();
      await ws.close();
      rmSync(wsDir, { recursive: true, force: true });
    }

    // A tenant only the store names is swept on the ticks that scan the store (the first one, then
    // once a minute); one seen authenticating, on every tick.
    const sweptBy = new Map<string, number>();
    const scans: number[] = [];
    const loopKernel = {
      settleEvents: async () => undefined,
      drainEvents: async () => undefined,
      createContext: (c: { tenantId: string }) => c,
      scanEventTenants: async (afterSeq: number) => {
        scans.push(afterSeq);
        return { tenantIds: ['dormant'], headSeq: 7 };
      },
      getPort: (name: string) =>
        name === OPERATIONS_PORT
          ? {
              sweepUnknown: async (ctx: { tenantId: string }) => {
                sweptBy.set(ctx.tenantId, (sweptBy.get(ctx.tenantId) ?? 0) + 1);
                return { scanned: 0, confirmed: 0, rejected: 0, pending: 0, escalated: 0, promoted: 0 };
              },
            }
          : undefined,
    } as unknown as Kernel;
    const loopSrv = createOperatorServer({
      kernel: loopKernel,
      identity: {
        async verifyBearer(token: string) {
          return token === 'oidc-jwt'
            ? { authenticated: true as const, principal: { tenantId: 'tenant-oidc', actorId: 'sso-user', roles: ['operator'] } }
            : { authenticated: false as const, reason: 'unknown token' };
        },
      } as unknown as IdentityDriver,
      workerLoop: { enabled: true, intervalMs: 20 },
    });
    try {
      const { url } = await loopSrv.listen(0, '127.0.0.1');
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(sweptBy.get('tenant-oidc'), undefined, 'not swept before it is known');
      await (await fetch(`${url}/tasks`, { headers: { authorization: 'Bearer oidc-jwt' } })).text();
      await new Promise((r) => setTimeout(r, 150));
    } finally {
      await loopSrv.close();
    }
    assert.deepEqual(scans, [0], 'the whole log once; the next scan is a minute away');
    assert.equal(sweptBy.get('dormant'), 1);
    assert.ok((sweptBy.get('tenant-oidc') ?? 0) >= 2, `swept every tick once seen (${sweptBy.get('tenant-oidc')})`);

    // One tenant's failing sweep does not stop the next tenant's.
    const swept: string[] = [];
    const failures: string[] = [];
    const fakeKernel = {
      settleEvents: async () => undefined,
      drainEvents: async () => undefined,
      createContext: (c: { tenantId: string }) => c,
      getPort: (name: string) =>
        name === OPERATIONS_PORT
          ? {
              sweepUnknown: async (ctx: { tenantId: string }) => {
                if (ctx.tenantId === 'broken') throw new Error('store unreachable');
                swept.push(ctx.tenantId);
                return { scanned: 0, confirmed: 0, rejected: 0, pending: 0, escalated: 0, promoted: 0 };
              },
            }
          : undefined,
    } as unknown as Parameters<typeof runServerWorkerTick>[0];
    await runServerWorkerTick(fakeKernel, { tenantIds: ['a', 'broken', 'c'], onTenantError: (t) => failures.push(t) });
    assert.deepEqual(swept, ['a', 'c']);
    assert.deepEqual(failures, ['broken']);
  });

  it('allows operators to run client-owned tasks under the task actor, enforces rate limits/prompt cap, and validates CLI auth & webhooks', async () => {
    // 1. CLI startup auth guard rejects empty local-token boot but permits OIDC or set tokens
    const dummyIdentity = createLocalTokenIdentityDriver({});
    assert.throws(
      () =>
        assertServerAuthConfigured({
          identity: dummyIdentity,
          identityDriver: '@neusym/driver-identity-local-token',
        }),
      /NEUSYM_OPERATOR_TOKEN or LOCAL_API_TOKEN/
    );
    assert.doesNotThrow(() =>
      assertServerAuthConfigured({
        identity: dummyIdentity,
        identityDriver: '@neusym/driver-identity-local-token',
        localApiToken: 'local-secret',
      })
    );
    assert.doesNotThrow(() =>
      assertServerAuthConfigured({
        identity: dummyIdentity,
        identityDriver: '@neusym/driver-identity-oidc',
      })
    );

    // 2. CLI webhook JSON parsing + producer registration + operator running client task + rate limiting + prompt cap
    let nowMs = 1_750_000_000_000;
    const fakeClock = { nowMs: () => nowMs, nowIso: () => new Date(nowMs).toISOString() };
    const wsDir = mkdtempSync(join(tmpdir(), 'neusym-server-review-'));
    writeFileSync(
      join(wsDir, 'workspace.json'),
      JSON.stringify({
        level: 'review',
        profile: 'test',
        kits: [
          '@neusym/kit-intake@0.1.0',
          '@neusym/kit-tasks@0.1.0',
          '@neusym/kit-harness@0.1.0',
          '@neusym/kit-tool-gateway@0.1.0',
          '@neusym/kit-secrets@0.1.0',
          '@neusym/kit-budget@0.1.0',
          '@neusym/kit-tenancy@0.1.0',
          '@neusym/kit-injection-guard@0.1.0',
          '@neusym/kit-observability@0.1.0',
        ],
        grants: { systemStore: ['tenancy'] },
      })
    );
    const ws = await openServerWorkspace(wsDir, {
      fallbackRoot: repoRoot,
      clock: fakeClock,
      runtimeOverrides: { model: { turns: [{ text: 'done' }] }, vault: { env: {} } },
    });
    const webhooks = parseWebhookConfig(
      JSON.stringify({
        github: { secret: 'whsec-cli', producerToken: 'prod-gh-1', promptTemplate: 'Handle GitHub event' },
      }),
      'tenant-a'
    );
    assert.equal(await registerWebhookProducers(ws.kernel, webhooks), 1);

    const srv = createOperatorServer({
      kernel: ws.kernel,
      clock: fakeClock,
      webhooks,
      maxPromptChars: 40,
      rateLimit: { windowMs: 10_000, maxRequests: 6 },
      shutdownTimeoutMs: 250,
      tokens: {
        'tok-alice': { tenantId: 'tenant-a', actorId: 'alice', roles: ['client'] },
        'tok-op': { tenantId: 'tenant-a', actorId: 'operator', roles: ['operator'] },
      },
    });
    try {
      const { url } = await srv.listen(0, '127.0.0.1');

      // Prompt cap rejects oversized prompt with 400
      const tooLong = await fetch(`${url}/tasks`, {
        method: 'POST',
        headers: { authorization: 'Bearer tok-alice', 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'x'.repeat(41), run: false }),
      });
      assert.equal(tooLong.status, 400);

      // Client creates queued task (owned by alice)
      const createRes = await fetch(`${url}/tasks`, {
        method: 'POST',
        headers: { authorization: 'Bearer tok-alice', 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'Client queued task', run: false }),
      });
      assert.equal(createRes.status, 201);
      const { task: created } = (await createRes.json()) as { task: { id: string; actorId?: string } };
      assert.equal(created.actorId, 'alice');

      // Operator triggers POST /tasks/:id/run on alice's task -> succeeds without TASK_ACTOR_MISMATCH
      // and keeps the task owned/executed by alice.
      const runRes = await fetch(`${url}/tasks/${created.id}/run`, {
        method: 'POST',
        headers: { authorization: 'Bearer tok-op' },
      });
      assert.equal(runRes.status, 200);
      const { task: ran } = (await runRes.json()) as { task: { id: string; status: string; actorId?: string } };
      assert.equal(ran.status, 'completed');
      assert.equal(ran.actorId, 'alice');

      // CLI-parsed & registered webhook succeeds end-to-end
      const rawBody = JSON.stringify({ payload: { pr: 7 } });
      const ts = String(nowMs);
      const sig = signWebhookPayload('whsec-cli', ts, rawBody, { source: 'github', eventId: 'evt-cli-1' });
      const whRes = await fetch(`${url}/webhooks/github`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-neusym-timestamp': ts,
          'x-neusym-event-id': 'evt-cli-1',
          'x-neusym-signature': sig,
        },
        body: rawBody,
      });
      assert.equal(whRes.status, 202);

      // Rate limit triggers 429 + Retry-After after 6 requests in the 10s window, then recovers once window passes
      let limitedStatus = 0;
      let retryAfter: string | null = null;
      for (let i = 0; i < 10; i++) {
        const r = await fetch(`${url}/tasks/${created.id}`, {
          headers: { authorization: 'Bearer tok-op' },
        });
        if (r.status === 429) {
          limitedStatus = r.status;
          retryAfter = r.headers.get('retry-after');
          break;
        }
      }
      assert.equal(limitedStatus, 429);
      assert.ok(retryAfter && Number(retryAfter) >= 1);

      nowMs += 10_000;
      const recovered = await fetch(`${url}/tasks/${created.id}`, {
        headers: { authorization: 'Bearer tok-op' },
      });
      assert.equal(recovered.status, 200);
    } finally {
      await srv.close();
      await ws.close();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it(
    'automatically enforces supply-chain@1 vetting before importing pack connectors in openServerWorkspace',
    { skip: !hasSupplyChainKit && 'EE kit-supply-chain not present in OSS checkout' },
    async () => {
    const wsDir = mkdtempSync(join(tmpdir(), 'neusym-server-sc-'));
    try {
      const markerPath = join(wsDir, 'conn-ran.txt');
      const connDir = join(wsDir, 'custom-conn');
      const { mkdirSync, existsSync } = await import('node:fs');
      mkdirSync(connDir, { recursive: true });
      writeFileSync(
        join(connDir, 'manifest.json'),
        JSON.stringify({
          id: 'custom-conn',
          version: '1.0.0',
          requires: ['tools@1'],
          configSchema: { type: 'object', additionalProperties: false, properties: {} },
        })
      );
      const entryPath = join(connDir, 'index.mjs');
      writeFileSync(
        entryPath,
        [
          `import { writeFileSync } from 'node:fs';`,
          `writeFileSync(${JSON.stringify(markerPath)}, 'executed');`,
          `export default {`,
          `  manifest: { id: 'custom-conn', version: '1.0.0', requires: ['tools@1'], configSchema: { type: 'object', additionalProperties: false, properties: {} } },`,
          `  create: () => [{ name: 'custom.ping', description: 'ping', effect: 'read', inputSchema: { type: 'object', properties: {} }, execute: () => ({ data: { pong: true }, untrusted: false }) }],`,
          `};`,
        ].join('\n')
      );
      writeFileSync(
        join(wsDir, 'pack.json'),
        JSON.stringify({
          id: 'custom-pack',
          version: '1.0.0',
          minLevel: 'review',
          needsPorts: ['tools@1'],
          connectors: { custom: './custom-conn/index.mjs' },
        })
      );

      const baseWorkspace = {
        level: 'review',
        profile: 'local',
        kits: [
          '@neusym/kit-intake@0.1.0',
          '@neusym/kit-tasks@0.1.0',
          '@neusym/kit-harness@0.1.0',
          '@neusym/kit-tool-gateway@0.1.0',
          '@neusym/kit-secrets@0.1.0',
          '@neusym/kit-budget@0.1.0',
          '@neusym/kit-tenancy@0.1.0',
          '@neusym/kit-injection-guard@0.1.0',
          '@neusym/kit-observability@0.1.0',
          '@neusym/kit-supply-chain@0.1.0',
        ],
        grants: { systemStore: ['tenancy'] },
      };

      // 1. With pack attached BEFORE vetting, openServerWorkspace refuses with PACKAGE_NOT_VETTED
      //    and never executes connector module code.
      writeFileSync(join(wsDir, 'workspace.json'), JSON.stringify({ ...baseWorkspace, packs: ['./pack.json'] }));
      await assert.rejects(
        openServerWorkspace(wsDir, { fallbackRoot: repoRoot, supplyChainTenantId: 'tenant-sc' }),
        (err: unknown) => (err as { code?: unknown }).code === 'PACKAGE_NOT_VETTED'
      );
      assert.equal(existsSync(markerPath), false, 'unvetted connector must not execute on boot');

      // 2. Vet the exact package digest in supply-chain@1 (persisted in local SQLite store)
      writeFileSync(join(wsDir, 'workspace.json'), JSON.stringify(baseWorkspace));
      const bootstrapWs = await openServerWorkspace(wsDir, { fallbackRoot: repoRoot, supplyChainTenantId: 'tenant-sc' });
      try {
        const sc = bootstrapWs.kernel.requirePort<SupplyChainPort>(SUPPLY_CHAIN_PORT);
        const ctx = bootstrapWs.kernel.createContext({ tenantId: 'tenant-sc', actorId: 'sec-admin' });
        await sc.registerVetting(ctx, {
          packageName: 'custom-conn',
          version: '1.0.0',
          digest: computePackageDigest(connDir, entryPath),
        });
      } finally {
        await bootstrapWs.close();
      }

      // 3. Re-enable pack: openServerWorkspace verifies digest against supply-chain@1 and loads cleanly!
      writeFileSync(join(wsDir, 'workspace.json'), JSON.stringify({ ...baseWorkspace, packs: ['./pack.json'] }));
      const verifiedWs = await openServerWorkspace(wsDir, { fallbackRoot: repoRoot, supplyChainTenantId: 'tenant-sc' });
      try {
        const tools = verifiedWs.kernel.requirePort<ToolsPort>(TOOLS_PORT);
        assert.ok(tools.getTool('custom.ping'));
        assert.equal(existsSync(markerPath), true);
      } finally {
        await verifiedWs.close();
      }
    } finally {
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it(
    'composes host verifyPackage with supply-chain@1 and forwards supplyChainRegistry for allowedRegistries',
    { skip: !hasSupplyChainKit && 'EE kit-supply-chain not present in OSS checkout' },
    async () => {
    const wsDir = mkdtempSync(join(tmpdir(), 'neusym-server-sc-reg-'));
    try {
      const { mkdirSync } = await import('node:fs');
      const connDir = join(wsDir, 'reg-conn');
      mkdirSync(connDir, { recursive: true });
      writeFileSync(
        join(connDir, 'manifest.json'),
        JSON.stringify({
          id: 'reg-conn',
          version: '1.0.0',
          requires: ['tools@1'],
          configSchema: { type: 'object', additionalProperties: false, properties: {} },
        })
      );
      const entryPath = join(connDir, 'index.mjs');
      writeFileSync(
        entryPath,
        [
          `export default {`,
          `  manifest: { id: 'reg-conn', version: '1.0.0', requires: ['tools@1'], configSchema: { type: 'object', additionalProperties: false, properties: {} } },`,
          `  create: () => [{ name: 'reg.ping', description: 'ping', effect: 'read', inputSchema: { type: 'object', properties: {} }, execute: () => ({ data: { ok: true }, untrusted: false }) }],`,
          `};`,
        ].join('\n')
      );
      writeFileSync(
        join(wsDir, 'pack.json'),
        JSON.stringify({
          id: 'reg-pack',
          version: '1.0.0',
          minLevel: 'review',
          needsPorts: ['tools@1'],
          connectors: { reg: './reg-conn/index.mjs' },
        })
      );
      const baseWorkspace = {
        level: 'review',
        profile: 'local',
        kits: [
          '@neusym/kit-intake@0.1.0',
          '@neusym/kit-tasks@0.1.0',
          '@neusym/kit-harness@0.1.0',
          '@neusym/kit-tool-gateway@0.1.0',
          '@neusym/kit-secrets@0.1.0',
          '@neusym/kit-budget@0.1.0',
          '@neusym/kit-tenancy@0.1.0',
          '@neusym/kit-injection-guard@0.1.0',
          '@neusym/kit-observability@0.1.0',
          '@neusym/kit-supply-chain@0.1.0',
        ],
        grants: { systemStore: ['tenancy'] },
        kitConfigs: {
          'supply-chain': { allowedRegistries: ['https://registry.internal'] },
        },
      };

      // 1. Host verifyPackage allows, but supply-chain@1 still denies unvetted connector (composed, not replaced)
      writeFileSync(join(wsDir, 'workspace.json'), JSON.stringify({ ...baseWorkspace, packs: ['./pack.json'] }));
      await assert.rejects(
        openServerWorkspace(wsDir, {
          fallbackRoot: repoRoot,
          supplyChainTenantId: 'tenant-reg',
          supplyChainRegistry: 'https://registry.internal',
          verifyPackage: () => ({ allowed: true }),
        }),
        (err: unknown) => (err as { code?: unknown }).code === 'PACKAGE_NOT_VETTED'
      );

      // 2. Vet the connector with the allowed registry
      writeFileSync(join(wsDir, 'workspace.json'), JSON.stringify(baseWorkspace));
      const bootstrapWs = await openServerWorkspace(wsDir, { fallbackRoot: repoRoot, supplyChainTenantId: 'tenant-reg' });
      try {
        const sc = bootstrapWs.kernel.requirePort<SupplyChainPort>(SUPPLY_CHAIN_PORT);
        const ctx = bootstrapWs.kernel.createContext({ tenantId: 'tenant-reg', actorId: 'sec-admin' });
        await sc.registerVetting(ctx, {
          packageName: 'reg-conn',
          version: '1.0.0',
          digest: computePackageDigest(connDir, entryPath),
          registry: 'https://registry.internal',
        });
      } finally {
        await bootstrapWs.close();
      }

      // 3. Registry absent -> denied; different registry -> denied; matching registry -> allowed
      writeFileSync(join(wsDir, 'workspace.json'), JSON.stringify({ ...baseWorkspace, packs: ['./pack.json'] }));
      await assert.rejects(
        openServerWorkspace(wsDir, { fallbackRoot: repoRoot, supplyChainTenantId: 'tenant-reg' }),
        (err: unknown) => (err as { code?: unknown }).code === 'REGISTRY_NOT_ALLOWED'
      );
      await assert.rejects(
        openServerWorkspace(wsDir, {
          fallbackRoot: repoRoot,
          supplyChainTenantId: 'tenant-reg',
          supplyChainRegistry: 'https://registry.other',
        }),
        (err: unknown) => (err as { code?: unknown }).code === 'REGISTRY_NOT_ALLOWED'
      );
      const okWs = await openServerWorkspace(wsDir, {
        fallbackRoot: repoRoot,
        supplyChainTenantId: 'tenant-reg',
        supplyChainRegistry: 'https://registry.internal',
        verifyPackage: () => ({ allowed: true }),
      });
      await okWs.close();
    } finally {
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('parseWebhookConfig preserves and validates workerRole and agentDefId and forwards them to admitted tasks', async () => {
    const parsed = parseWebhookConfig(
      JSON.stringify({
        github: {
          secret: 'whsec-role',
          producerToken: 'prod-role-1',
          promptTemplate: 'Triage repository event',
          workerRole: 'triage',
          agentDefId: '  def-triage-v2  ',
        },
      }),
      'tenant-a'
    );
    assert.equal(parsed.github?.workerRole, 'triage');
    assert.equal(parsed.github?.agentDefId, 'def-triage-v2');

    assert.throws(
      () =>
        parseWebhookConfig(
          JSON.stringify({ bad: { producerToken: 'p', workerRole: 'BAD ROLE!' } }),
          'tenant-a'
        ),
      /workerRole/
    );
    assert.throws(
      () =>
        parseWebhookConfig(
          JSON.stringify({ bad: { producerToken: 'p', agentDefId: '   ' } }),
          'tenant-a'
        ),
      /agentDefId/
    );

    let nowMs = 1_750_000_000_000;
    const fakeClock = { nowMs: () => nowMs, nowIso: () => new Date(nowMs).toISOString() };
    const wsDir = mkdtempSync(join(tmpdir(), 'neusym-server-wh-role-'));
    writeFileSync(
      join(wsDir, 'workspace.json'),
      JSON.stringify({
        level: 'review',
        profile: 'test',
        kits: [
          '@neusym/kit-intake@0.1.0',
          '@neusym/kit-tasks@0.1.0',
          '@neusym/kit-harness@0.1.0',
          '@neusym/kit-tool-gateway@0.1.0',
          '@neusym/kit-secrets@0.1.0',
          '@neusym/kit-budget@0.1.0',
          '@neusym/kit-tenancy@0.1.0',
          '@neusym/kit-injection-guard@0.1.0',
          '@neusym/kit-observability@0.1.0',
        ],
        grants: { systemStore: ['tenancy'] },
        kitConfigs: { tasks: { allowedCreateRoles: ['triage'] } },
      })
    );
    const ws = await openServerWorkspace(wsDir, {
      fallbackRoot: repoRoot,
      clock: fakeClock,
      runtimeOverrides: { model: { turns: [{ text: 'ok' }] }, vault: { env: {} } },
    });
    assert.equal(await registerWebhookProducers(ws.kernel, parsed), 1);
    const srv = createOperatorServer({ kernel: ws.kernel, clock: fakeClock, webhooks: parsed });
    try {
      const { url } = await srv.listen(0, '127.0.0.1');
      const rawBody = JSON.stringify({ payload: { issue: 42 } });
      const ts = String(nowMs);
      const sig = signWebhookPayload('whsec-role', ts, rawBody, { source: 'github', eventId: 'evt-role-1' });
      const res = await fetch(`${url}/webhooks/github`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-neusym-timestamp': ts,
          'x-neusym-event-id': 'evt-role-1',
          'x-neusym-signature': sig,
        },
        body: rawBody,
      });
      assert.equal(res.status, 202);
      const { taskId } = (await res.json()) as { taskId: string };
      const tasks = ws.kernel.requirePort<TasksPort>(TASKS_PORT);
      const task = await tasks.getTask(ws.kernel.createContext({ tenantId: 'tenant-a' }), taskId);
      assert.equal(task?.workerRole, 'triage');
      assert.equal(task?.agentDefId, 'def-triage-v2');
    } finally {
      await srv.close();
      await ws.close();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('reports the trace a request ran in, which the events it caused carry', async () => {
    const wsDir = createTempCommitWorkspace();
    const ws = await openServerWorkspace(wsDir, {
      fallbackRoot: repoRoot,
      runtimeOverrides: { model: { turns: [{ text: 'ok' }] }, vault: { env: {} } },
    });
    const finished: ServerRequestRecord[] = [];
    const srv = createOperatorServer({
      kernel: ws.kernel,
      tokens: { 'tok-op': { tenantId: 'tenant-a', actorId: 'ops', roles: ['operator'] } },
      onRequestFinished: (r) => finished.push(r),
    });
    try {
      const { url } = await srv.listen(0, '127.0.0.1');
      const res = await fetch(`${url}/tasks`, {
        method: 'POST',
        headers: { authorization: 'Bearer tok-op', 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: 'traced' }),
      });
      assert.equal(res.status, 201);
      const { task } = (await res.json()) as { task: { id: string } };
      for (let i = 0; i < 100 && finished.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
      const traceId = finished[0]?.traceId;
      assert.ok(traceId, 'the request made a context');
      assert.equal(finished[0]!.tenantId, 'tenant-a');
      const events = await ws.kernel.readEvents('tenant-a', { traceId });
      assert.ok(events.some((e) => e.type === 'task.changed' && (e.payload as { taskId?: string }).taskId === task.id));
    } finally {
      await srv.close();
      await ws.close();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('hands the error behind a 500 to onInternalError, never to the client, and survives a throwing listener', async () => {
    const wsDir = createTempCommitWorkspace();
    const ws = await openServerWorkspace(wsDir, {
      fallbackRoot: repoRoot,
      runtimeOverrides: { model: { turns: [{ text: 'ok' }] }, vault: { env: {} } },
    });
    const failure = new Error("EIO: i/o error, read '/srv/neusym/state.db'");
    const broken: Partial<ApprovalsPort> = {
      listApprovals: async () => {
        throw failure;
      },
    };
    // The kernel as the server sees it, with approvals@1 failing unexpectedly.
    const kernel = Object.create(ws.kernel, {
      getPort: { value: (port: string) => (port === APPROVALS_PORT ? broken : ws.kernel.getPort(port)) },
    }) as typeof ws.kernel;
    const seen: { err: unknown; method: string; path: string; requestId?: string; traceId?: string }[] = [];
    let throwInListener = false;
    const srv = createOperatorServer({
      kernel,
      tokens: { 'tok-bob': { tenantId: 'tenant-a', actorId: 'bob', roles: ['approver', 'operator', 'client'] } },
      onInternalError: (err, request) => {
        seen.push({ err, ...request });
        if (throwInListener) throw new Error('logger down');
      },
    });
    try {
      const { url } = await srv.listen(0, '127.0.0.1');
      const auth = { authorization: 'Bearer tok-bob' };
      const res = await fetch(`${url}/approvals?status=pending`, { headers: auth });
      assert.equal(res.status, 500);
      assert.deepEqual(await res.json(), { error: 'INTERNAL_ERROR', message: 'Internal server error.' });
      // With the trace of the context the request ran in, which its events carry too.
      assert.match(seen[0]?.traceId ?? '', /^tr/);
      assert.deepEqual(seen, [
        { err: failure, method: 'GET', path: '/approvals', requestId: res.headers.get('x-request-id'), traceId: seen[0]!.traceId },
      ]);

      // Errors the server raises on purpose (here a 401) are the client's answer, not an internal failure.
      assert.equal((await fetch(`${url}/approvals`)).status, 401);
      assert.equal(seen.length, 1);

      throwInListener = true;
      assert.equal((await fetch(`${url}/approvals`, { headers: auth })).status, 500);
      assert.equal(seen.length, 2);
    } finally {
      await srv.close();
      await ws.close();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('describes an event delivery issue in one line: failed handlers (the first five), round limit, retry', () => {
    const failure = (n: number) => ({
      tenantId: 't1',
      consumerId: 'kit:audit',
      eventSeq: n,
      eventType: 'task.done',
      message: `boom ${n}`,
      attempts: 2,
      deadLettered: false,
    });
    assert.equal(
      describeDeliveryIssue({
        tenantId: 't1',
        report: { delivered: 0, failed: 7, failures: [1, 2, 3, 4, 5, 6, 7].map(failure), roundLimitReached: true },
        retryInMs: 500,
      }),
      'event delivery for tenant "t1": ' +
        [1, 2, 3, 4, 5].map((n) => `kit:audit failed on task.done #${n} (attempt 2): boom ${n}`).join('; ') +
        '; 2 more failures; stopped at the round limit (handlers keep producing events: likely a loop); retrying in 500ms'
    );
    assert.equal(
      describeDeliveryIssue({ tenantId: '*', error: new Error('LISTEN connection lost') }),
      'event delivery for tenant "*": delivery threw'
    );
  });
});
