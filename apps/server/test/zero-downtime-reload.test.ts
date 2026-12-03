import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { INTAKE_PORT, type IntakePort, type TrustedProducerOptions } from '@neusym/contract-intake';
import type { RuntimeContext } from '@neusym/sdk';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import type { Kernel } from '@neusym/kernel';
import { KernelSupervisor } from '@neusym/loader';
import { createOperatorServer, openServerWorkspace, parseWebhookConfig } from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');

const BASE_KITS = [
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
];

function writeWorkspace(dir: string, extraKits: readonly string[] = [], profile = 'test'): void {
  writeFileSync(
    join(dir, 'workspace.json'),
    JSON.stringify(
      {
        level: 'commit',
        profile,
        kits: [...BASE_KITS, ...extraKits],
        grants: { systemStore: ['tenancy'] },
      },
      null,
      2
    )
  );
}

describe('Zero-Downtime KernelSupervisor & POST /admin/reload', () => {
  it('hot-reloads added kits with zero dropped requests, preserves active generation on invalid shadow config, and enforces platform_admin and admin:reload', async () => {
    const wsDir = mkdtempSync(join(tmpdir(), 'neusym-hot-reload-'));
    writeWorkspace(wsDir);

    const supervisor = new KernelSupervisor({
      openWorkspace: () => openServerWorkspace(wsDir, { fallbackRoot: repoRoot }),
    });
    await supervisor.start();

    const srv = createOperatorServer({
      kernel: supervisor.kernel,
      getKernel: () => supervisor.kernel,
      reloadWorkspace: () => supervisor.reload(),
      tokens: {
        'admin-op': {
          tenantId: 't-reload',
          actorId: 'ops-admin',
          roles: ['operator', 'platform_admin'],
        },
        'tenant-op': {
          tenantId: 't-reload',
          actorId: 'ops-tenant',
          roles: ['operator', 'approver', 'client'],
        },
        'scoped-readonly': {
          tenantId: 't-reload',
          actorId: 'ops-ro',
          roles: ['platform_admin'],
          permissions: ['tasks:read'],
        },
      },
    });
    const bound = await srv.listen(0, '127.0.0.1');

    try {
      // 0. A tenant's operator cannot reload the workspace every tenant runs on: that is a platform admin's.
      const tenantReload = await fetch(`${bound.url}/admin/reload`, {
        method: 'POST',
        headers: { authorization: 'Bearer tenant-op' },
      });
      assert.equal(tenantReload.status, 403);
      assert.equal(((await tenantReload.json()) as { error?: string }).error, 'FORBIDDEN');
      assert.equal(supervisor.generation, 1);

      // 1. Scoped token lacking `admin:reload` is denied with 403 INSUFFICIENT_PERMISSIONS
      const deniedReload = await fetch(`${bound.url}/admin/reload`, {
        method: 'POST',
        headers: { authorization: 'Bearer scoped-readonly' },
      });
      assert.equal(deniedReload.status, 403);
      const deniedBody = (await deniedReload.json()) as { error?: string };
      assert.equal(deniedBody.error, 'INSUFFICIENT_PERMISSIONS');

      // 2. Generation 1 does not have `@neusym/kit-constraints` loaded -> GET /constraints returns 503 PORT_UNAVAILABLE
      const constraintsBefore = await fetch(`${bound.url}/constraints`, {
        headers: { authorization: 'Bearer admin-op' },
      });
      assert.equal(constraintsBefore.status, 503);

      // 3. Broken workspace config fails shadow boot cleanly while active Generation 1 keeps serving 200 OK
      writeWorkspace(wsDir, [], 'nonexistent-broken-profile');
      const failedReload = await fetch(`${bound.url}/admin/reload`, {
        method: 'POST',
        headers: { authorization: 'Bearer admin-op' },
      });
      assert.equal(failedReload.status, 400);
      const failedBody = (await failedReload.json()) as { error?: string };
      assert.equal(failedBody.error, 'RELOAD_FAILED');
      assert.equal(supervisor.generation, 1);

      const healthyAfterFailedReload = await fetch(`${bound.url}/tasks`, {
        headers: { authorization: 'Bearer admin-op' },
      });
      assert.equal(healthyAfterFailedReload.status, 200);

      // 4. Valid workspace update adding `@neusym/kit-constraints@0.1.0` swaps atomically to Generation 2 with zero dropped requests
      writeWorkspace(wsDir, ['@neusym/kit-constraints@0.1.0'], 'test');
      const [reloadRes, ...concurrentReads] = await Promise.all([
        fetch(`${bound.url}/admin/reload`, {
          method: 'POST',
          headers: { authorization: 'Bearer admin-op' },
        }),
        ...Array.from({ length: 6 }, () =>
          fetch(`${bound.url}/tasks`, {
            headers: { authorization: 'Bearer admin-op' },
          })
        ),
      ]);

      assert.equal(reloadRes.status, 200);
      const reloadJson = (await reloadRes.json()) as {
        reloaded: boolean;
        generation: number;
        kits: string[];
      };
      assert.equal(reloadJson.reloaded, true);
      assert.equal(reloadJson.generation, 2);
      assert.ok(reloadJson.kits.includes('constraints'));

      for (const readRes of concurrentReads) {
        assert.equal(readRes.status, 200);
      }

      // Generation 2 now serves `/constraints`!
      const constraintsAfter = await fetch(`${bound.url}/constraints`, {
        headers: { authorization: 'Bearer admin-op' },
      });
      assert.equal(constraintsAfter.status, 200);
    } finally {
      await srv.close();
      await supervisor.close();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });
});

describe('a reload while work is running', () => {
  it('a request that started before the swap ends on its own kernel, which stays open until it has', async () => {
    const wsDir = mkdtempSync(join(tmpdir(), 'neusym-reload-pin-'));
    writeWorkspace(wsDir);
    const supervisor = new KernelSupervisor({
      openWorkspace: () => openServerWorkspace(wsDir, { fallbackRoot: repoRoot }),
    });
    await supervisor.start();
    const internalErrors: unknown[] = [];
    const srv = createOperatorServer({
      kernel: supervisor.kernel,
      workspace: supervisor,
      tokens: { op: { tenantId: 't-pin', actorId: 'op', roles: ['operator'] } },
      onInternalError: (err) => internalErrors.push(err),
    });
    const bound = await srv.listen(0, '127.0.0.1');
    try {
      // POST /tasks sends its headers and part of its body, so the request is running (it has taken
      // the tasks port) when the reload swaps kernels; the rest of the body follows the swap.
      const body = JSON.stringify({ prompt: 'started before the reload' });
      let pending: ReturnType<typeof request> | undefined;
      const response = new Promise<{ status: number; body: string }>((resolveRes, reject) => {
        pending = request(
          {
            host: '127.0.0.1',
            port: Number(new URL(bound.url).port),
            method: 'POST',
            path: '/tasks',
            headers: { authorization: 'Bearer op', 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
          },
          (res) => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', (c: string) => (text += c));
            res.on('end', () => resolveRes({ status: res.statusCode ?? 0, body: text }));
          }
        );
        pending.on('error', reject);
      });
      pending!.write(body.slice(0, 10));
      await new Promise((r) => setTimeout(r, 300));

      const outcome = await supervisor.reload();
      let retired = false;
      void outcome.retired.then(() => (retired = true));
      // A request that starts after the swap runs on the new kernel.
      const later = await fetch(`${bound.url}/tasks`, { headers: { authorization: 'Bearer op' } });
      assert.equal(later.status, 200);
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(retired, false, 'the old generation is not closed while a request still runs on it');

      pending!.end(body.slice(10));
      const res = await response;
      assert.equal(res.status, 201, res.body);
      assert.equal((JSON.parse(res.body) as { task: { prompt: string } }).task.prompt, 'started before the reload');
      assert.deepEqual(internalErrors, []);
      await outcome.retired;
    } finally {
      await srv.close();
      await supervisor.close();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('an operator ingesting under its own api:<tenant>:<actor> source is still trusted after a reload', async () => {
    const wsDir = mkdtempSync(join(tmpdir(), 'neusym-reload-ingest-'));
    writeWorkspace(wsDir);
    const supervisor = new KernelSupervisor({
      openWorkspace: () => openServerWorkspace(wsDir, { fallbackRoot: repoRoot }),
    });
    await supervisor.start();
    const srv = createOperatorServer({
      kernel: supervisor.kernel,
      workspace: supervisor,
      tokens: { op: { tenantId: 't-ingest', actorId: 'op', roles: ['operator'] } },
    });
    const bound = await srv.listen(0, '127.0.0.1');
    const ingest = (eventId: string) =>
      fetch(`${bound.url}/events/ingest`, {
        method: 'POST',
        headers: { authorization: 'Bearer op', 'content-type': 'application/json' },
        body: JSON.stringify({ eventId, eventType: 'sync.completed', payload: { n: 1 } }),
      });
    try {
      const before = await ingest('ev-before');
      assert.equal(before.status, 202, await before.text());
      const outcome = await supervisor.reload();
      await outcome.retired;
      // The new kernel's intake never saw the server's token for api:op: it is registered again.
      const after = await ingest('ev-after');
      assert.equal(after.status, 202, await after.text());
    } finally {
      await srv.close();
      await supervisor.close();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('an event stream follows a reload made outside any request (as SIGHUP does)', async () => {
    const wsDir = mkdtempSync(join(tmpdir(), 'neusym-reload-sse-'));
    writeWorkspace(wsDir);
    const supervisor = new KernelSupervisor({
      openWorkspace: () => openServerWorkspace(wsDir, { fallbackRoot: repoRoot }),
    });
    await supervisor.start();
    const srv = createOperatorServer({
      kernel: supervisor.kernel,
      workspace: supervisor,
      // The fallback poll never runs here: the stream must be woken by the new kernel's events.
      eventStreamPollMs: 600_000,
      tokens: { op: { tenantId: 't-sse', actorId: 'op', roles: ['operator'] } },
    });
    const bound = await srv.listen(0, '127.0.0.1');
    const abort = new AbortController();
    try {
      const res = await fetch(`${bound.url}/events/stream`, { headers: { authorization: 'Bearer op' }, signal: abort.signal });
      assert.equal(res.status, 200);
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let text = '';
      const readUntil = async (re: RegExp, ms: number): Promise<boolean> => {
        const deadline = Date.now() + ms;
        while (!re.test(text)) {
          const left = deadline - Date.now();
          if (left <= 0) return false;
          const chunk = await Promise.race([reader.read(), new Promise<null>((r) => setTimeout(() => r(null), left))]);
          if (chunk === null || chunk.done) return re.test(text);
          text += decoder.decode(chunk.value, { stream: true });
        }
        return true;
      };
      assert.ok(await readUntil(/: connected/, 5_000));

      // The reload no request made: the server is told by the supervisor, not by a request.
      const outcome = await supervisor.reload();
      const next = supervisor.kernel;
      const tasks = next.getPort<TasksPort>(TASKS_PORT)!;
      await tasks.createTask(next.createContext({ tenantId: 't-sse', actorId: 'op' }), { prompt: 'after the reload' });
      await next.settleEvents();
      assert.ok(await readUntil(/event: task\.changed/, 5_000), `no task event on the stream after the reload:\n${text}`);
      await outcome.retired;
    } finally {
      abort.abort();
      await srv.close();
      await supervisor.close();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });
});

describe('POST /events/ingest under the caller\'s own source', () => {
  /** The kernel, with its intake@1 recording each producer the server registers. */
  function recordingIntake(kernel: Kernel) {
    const registered: { tenantId: string; producerId: string; token: string; options?: TrustedProducerOptions }[] = [];
    const real = kernel.getPort<IntakePort>(INTAKE_PORT)!;
    const intake = new Proxy(real, {
      get(target, prop) {
        if (prop === 'registerTrustedProducer') {
          return async (ctx: RuntimeContext, producerId: string, token: string, options?: TrustedProducerOptions) => {
            registered.push({ tenantId: ctx.tenantId, producerId, token, ...(options !== undefined ? { options } : {}) });
            await target.registerTrustedProducer(ctx, producerId, token, options);
          };
        }
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    const wrapped = new Proxy(kernel, {
      get(target, prop) {
        if (prop === 'getPort') return (port: string) => (port === INTAKE_PORT ? intake : target.getPort(port));
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    return { kernel: wrapped, real, registered };
  }

  it('gives each tenant\'s actor a producer and token of its own, good in that tenant only', async () => {
    const wsDir = mkdtempSync(join(tmpdir(), 'neusym-ingest-tenants-'));
    writeWorkspace(wsDir);
    const ws = await openServerWorkspace(wsDir, { fallbackRoot: repoRoot });
    const { kernel, real, registered } = recordingIntake(ws.kernel);
    const srv = createOperatorServer({
      kernel,
      // One actor name in two tenants (an OIDC `sub` both providers issue, say), and a tenant id with a ':'.
      tokens: {
        a: { tenantId: 't-a', actorId: 'ops', roles: ['operator'] },
        b: { tenantId: 't-b', actorId: 'ops', roles: ['operator'] },
        c: { tenantId: 't-a:ops', actorId: 'x', roles: ['operator'] },
      },
    });
    const bound = await srv.listen(0, '127.0.0.1');
    const ingest = async (token: string, body: Record<string, unknown>) => {
      const res = await fetch(`${bound.url}/events/ingest`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ eventType: 'sync.completed', payload: { n: 1 }, ...body }),
      });
      return { status: res.status, body: (await res.json()) as { source?: string; error?: string } };
    };
    try {
      const fromA = await ingest('a', { eventId: 'e1' });
      const fromB = await ingest('b', { eventId: 'e1' });
      const fromC = await ingest('c', { eventId: 'e1' });
      assert.deepEqual([fromA.status, fromA.body.source], [202, 'api:t-a:ops']);
      assert.deepEqual([fromB.status, fromB.body.source], [202, 'api:t-b:ops']);
      assert.deepEqual([fromC.status, fromC.body.source], [202, 'api:t-a%3Aops:x']);
      assert.deepEqual(
        registered.map((r) => [r.producerId, [r.tenantId]]),
        [
          ['api:t-a:ops', ['t-a']],
          ['api:t-b:ops', ['t-b']],
          ['api:t-a%3Aops:x', ['t-a:ops']],
        ]
      );
      assert.equal(new Set(registered.map((r) => r.token)).size, 3, 'three tokens');

      // Tenant b's operator cannot ingest as tenant a's producer...
      const spoof = await ingest('b', { eventId: 'e2', source: 'api:t-a:ops' });
      assert.equal(spoof.status, 403);
      // ...nor would tenant a's token prove anything in tenant b.
      const aToken = registered[0]!.token;
      const inB = await real.ingestEvent(ws.kernel.createContext({ tenantId: 't-b', actorId: 'ops' }), {
        source: 'api:t-a:ops',
        eventId: 'e3',
        eventType: 'sync.completed',
        declaredTenantId: 't-b',
        producerToken: aToken,
      });
      assert.equal(inB.status, 'rejected_guard');
      assert.equal(inB.code, 'UNKNOWN_PRODUCER');
    } finally {
      await srv.close();
      await ws.close();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('keeps a bounded number of producer tokens, and a caller whose token was dropped gets a new one', async () => {
    const wsDir = mkdtempSync(join(tmpdir(), 'neusym-ingest-bound-'));
    writeWorkspace(wsDir);
    const ws = await openServerWorkspace(wsDir, { fallbackRoot: repoRoot });
    const { kernel, registered } = recordingIntake(ws.kernel);
    const srv = createOperatorServer({
      kernel,
      maxApiProducerTokens: 1,
      tokens: {
        one: { tenantId: 't1', actorId: 'one', roles: ['operator'] },
        two: { tenantId: 't1', actorId: 'two', roles: ['operator'] },
      },
    });
    const bound = await srv.listen(0, '127.0.0.1');
    const ingest = async (token: string, eventId: string) =>
      (
        await fetch(`${bound.url}/events/ingest`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ eventId, eventType: 'sync.completed' }),
        })
      ).status;
    try {
      assert.equal(await ingest('one', 'e1'), 202);
      assert.equal(await ingest('one', 'e2'), 202);
      assert.equal(registered.length, 1, 'a kept token is registered once');
      assert.equal(await ingest('two', 'e3'), 202);
      // "one"'s token was dropped for "two"'s: its next ingest registers a new one, and is trusted.
      assert.equal(await ingest('one', 'e4'), 202);
      assert.deepEqual(
        registered.map((r) => r.producerId),
        ['api:t1:one', 'api:t1:two', 'api:t1:one']
      );
      assert.notEqual(registered[2]!.token, registered[0]!.token);
    } finally {
      await srv.close();
      await ws.close();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('refuses a webhook source named like an ingest caller\'s own source', () => {
    const kernel = {} as Kernel;
    assert.throws(
      () => createOperatorServer({ kernel, webhooks: { 'api:t1:ops': { secret: 's', tenantId: 't1', producerToken: 'p' } } }),
      /must not start with "api:"/
    );
    assert.throws(() => parseWebhookConfig(JSON.stringify({ 'api:x': { producerToken: 'p' } }), 'default'), /must not start with "api:"/);
  });
});
