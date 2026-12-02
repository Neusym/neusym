import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { Kernel, KernelReadiness } from '@neusym/kernel';
import { createOperatorServer, openServerWorkspace, type ReadinessFailure, type ServerWorkspace } from '../src/index.js';

const repoRoot = resolve(import.meta.dirname, '../../../..');

const KITS = [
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

/** The kernel, with `checkReadiness` answered by `answer` when set. */
function withReadiness(kernel: Kernel, answer: () => KernelReadiness | undefined): Kernel {
  return new Proxy(kernel, {
    get(target, prop, receiver) {
      if (prop === 'checkReadiness') {
        return async (opts?: { timeoutMs?: number }) => answer() ?? target.checkReadiness(opts);
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as Kernel;
}

describe('@neusym/server probes and metrics', () => {
  let dir: string;
  let ws: ServerWorkspace;
  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'neusym-probes-'));
    writeFileSync(
      join(dir, 'workspace.json'),
      JSON.stringify({ level: 'commit', profile: 'test', kits: KITS, grants: { systemStore: ['tenancy'] } }, null, 2)
    );
    ws = await openServerWorkspace(dir, { fallbackRoot: repoRoot });
  });
  after(async () => {
    await ws.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('/livez and /health answer while the process is up; /readyz names each driver check without details', async () => {
    let fake: KernelReadiness | undefined;
    const changes: { ready: boolean; failures: readonly ReadinessFailure[] }[] = [];
    let nowMs = 1_000_000;
    const srv = createOperatorServer({
      kernel: withReadiness(ws.kernel, () => fake),
      clock: { nowMs: () => nowMs, nowIso: () => new Date(nowMs).toISOString() },
      onReadinessChange: (ready, failures) => changes.push({ ready, failures }),
    });
    const { url } = await srv.listen(0, '127.0.0.1');
    try {
      for (const path of ['/livez', '/health']) {
        const res = await fetch(`${url}${path}`);
        assert.equal(res.status, 200, path);
        assert.deepEqual(await res.json(), { status: 'ok' });
      }
      const ready = await fetch(`${url}/readyz`);
      assert.equal(ready.status, 200);
      const readyBody = (await ready.json()) as { status: string; checks: Record<string, string> };
      assert.equal(readyBody.status, 'ready');
      assert.equal(readyBody.checks.store, 'ok');
      assert.equal(readyBody.checks.bus, 'ok');
      assert.deepEqual(changes, [], 'starting ready is no change');

      fake = {
        ready: false,
        drivers: [
          { port: 'bus', driverId: 'bus-inproc', ready: true },
          { port: 'store', driverId: 'store-postgres', ready: false, code: 'STORE_UNAVAILABLE', message: 'connect ECONNREFUSED 10.0.0.5:5432' },
        ],
      };
      // A fresh answer is reused for a second: the failure shows once that has passed.
      assert.equal((await fetch(`${url}/readyz`)).status, 200);
      nowMs += 1_000;
      const down = await fetch(`${url}/readyz`);
      assert.equal(down.status, 503);
      const downText = await down.text();
      assert.deepEqual(JSON.parse(downText), { status: 'not_ready', checks: { bus: 'ok', store: 'failed' } });
      assert.doesNotMatch(downText, /ECONNREFUSED|10\.0\.0\.5/, 'the public probe never carries driver errors');
      assert.deepEqual(changes, [
        {
          ready: false,
          failures: [{ check: 'store', code: 'STORE_UNAVAILABLE', message: 'store-postgres: connect ECONNREFUSED 10.0.0.5:5432' }],
        },
      ]);

      fake = undefined;
      nowMs += 1_000;
      assert.equal((await fetch(`${url}/readyz`)).status, 200);
      assert.deepEqual(changes.at(-1), { ready: true, failures: [] });
    } finally {
      await srv.close();
    }
  });

  it('/metrics needs its own token, and counts requests by route and status, streams, ticks and UNKNOWN operations', async () => {
    const srv = createOperatorServer({
      kernel: ws.kernel,
      tokens: { 'op-t1': { tenantId: 't1', actorId: 'op-1', roles: ['operator'] } },
      metricsToken: 'scrape-token-123',
      workerLoop: { enabled: true, intervalMs: 20 },
      rateLimit: false,
    });
    const without = createOperatorServer({ kernel: ws.kernel, tokens: { 'op-t1': { tenantId: 't1', actorId: 'op-1', roles: ['operator'] } } });
    const { url } = await srv.listen(0, '127.0.0.1');
    const other = await without.listen(0, '127.0.0.1');
    try {
      assert.equal((await fetch(`${other.url}/metrics`, { headers: { authorization: 'Bearer op-t1' } })).status, 404, 'off without a metrics token');
      assert.equal((await fetch(`${url}/metrics`)).status, 401);
      assert.equal((await fetch(`${url}/metrics`, { headers: { authorization: 'Bearer op-t1' } })).status, 401, 'an operator token is not the scrape token');

      await fetch(`${url}/livez`);
      await fetch(`${url}/tasks`, { headers: { authorization: 'Bearer op-t1' } });
      await fetch(`${url}/tasks`, { headers: { authorization: 'Bearer wrong' } });
      await fetch(`${url}/nowhere`);
      // Let the worker loop tick a few times.
      await new Promise((r) => setTimeout(r, 200));

      const res = await fetch(`${url}/metrics`, { headers: { authorization: 'Bearer scrape-token-123' } });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'text/plain; version=0.0.4; charset=utf-8');
      const text = await res.text();
      assert.match(text, /^neusym_http_requests_total\{method="GET",route="livez",status="200"\} 1$/m);
      assert.match(text, /^neusym_http_requests_total\{method="GET",route="tasks\.list",status="200"\} 1$/m);
      assert.match(text, /^neusym_http_requests_total\{method="GET",route="tasks\.list",status="401"\} 1$/m);
      assert.match(text, /^neusym_http_requests_total\{method="GET",route="unmatched",status="404"\} 1$/m);
      assert.match(text, /^neusym_http_requests_total\{method="GET",route="metrics",status="401"\} 2$/m);
      assert.match(text, /^neusym_sse_active_streams 0$/m);
      const ticks = Number(/^neusym_worker_tick_duration_seconds_count (\d+)$/m.exec(text)?.[1]);
      assert.ok(ticks > 0, 'the worker loop ticked');
      assert.match(text, /^neusym_worker_tick_duration_seconds_bucket\{le="\+Inf"\} \d+$/m);
      assert.match(text, /^neusym_operations_unknown 0$/m);
      assert.match(text, /^process_resident_memory_bytes \d+$/m);
      assert.doesNotMatch(text, /t1/, 'no tenant id becomes a label');
    } finally {
      await srv.close();
      await without.close();
    }
  });

  it('/readyz fails while the worker loop is stopped or its latest tick failed', async () => {
    let failTicks = true;
    const kernel = new Proxy(ws.kernel, {
      get(target, prop, receiver) {
        if (prop === 'settleEvents') {
          return async () => {
            if (failTicks) throw new Error('store down');
            return target.settleEvents();
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as Kernel;
    let nowMs = 5_000_000;
    const srv = createOperatorServer({
      kernel,
      clock: { nowMs: () => nowMs, nowIso: () => new Date(nowMs).toISOString() },
      workerLoop: { enabled: true, intervalMs: 20, onError: () => undefined },
    });
    const { url } = await srv.listen(0, '127.0.0.1');
    try {
      await new Promise((r) => setTimeout(r, 120));
      const failing = await fetch(`${url}/readyz`);
      assert.equal(failing.status, 503);
      assert.equal(((await failing.json()) as { checks: Record<string, string> }).checks.worker, 'failed');
      failTicks = false;
      await new Promise((r) => setTimeout(r, 300));
      nowMs += 1_000;
      const recovered = await fetch(`${url}/readyz`);
      assert.equal(recovered.status, 200);
    } finally {
      await srv.close();
    }
  });

  it('/readyz stops reusing its last answer once the server begins to close', async () => {
    // The worker tick in flight holds close() open (it waits for the tick), so the server still answers.
    let tickStarted!: () => void;
    const started = new Promise<void>((r) => (tickStarted = r));
    let finishTick!: () => void;
    const tickGate = new Promise<void>((r) => (finishTick = r));
    const kernel = new Proxy(ws.kernel, {
      get(target, prop, receiver) {
        if (prop === 'settleEvents') {
          return async () => {
            tickStarted();
            await tickGate;
            return target.settleEvents();
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as Kernel;
    // A clock that never moves: a reused answer would be reused for good.
    const srv = createOperatorServer({
      kernel,
      clock: { nowMs: () => 7_000_000, nowIso: () => new Date(7_000_000).toISOString() },
      workerLoop: { enabled: true, intervalMs: 20, onError: () => undefined },
    });
    const { url } = await srv.listen(0, '127.0.0.1');
    let closing: Promise<void> | undefined;
    try {
      await started;
      assert.equal((await fetch(`${url}/readyz`)).status, 200);
      closing = srv.close();
      const during = await fetch(`${url}/readyz`);
      assert.equal(during.status, 503);
      assert.equal(((await during.json()) as { checks: Record<string, string> }).checks.server, 'failed');
    } finally {
      finishTick();
      await (closing ?? srv.close());
    }
  });

  it('/readyz answers for the new kernel at once after a reload swapped it in', async () => {
    const notReady = withReadiness(ws.kernel, () => ({
      ready: false,
      drivers: [{ port: 'store', driverId: 'store-postgres', ready: false, code: 'STORE_UNAVAILABLE', message: 'down' }],
    }));
    let current: Kernel = ws.kernel;
    let swapped: ((next: { readonly kernel: Kernel }) => void) | undefined;
    const srv = createOperatorServer({
      kernel: ws.kernel,
      workspace: {
        get kernel() {
          return current;
        },
        acquire: () => ({ kernel: current, release: () => undefined }),
        onSwap: (listener) => {
          swapped = listener;
          return () => (swapped = undefined);
        },
      },
      clock: { nowMs: () => 8_000_000, nowIso: () => new Date(8_000_000).toISOString() },
    });
    const { url } = await srv.listen(0, '127.0.0.1');
    try {
      assert.equal((await fetch(`${url}/readyz`)).status, 200);
      current = notReady;
      swapped!({ kernel: notReady });
      const after = await fetch(`${url}/readyz`);
      assert.equal(after.status, 503);
      assert.equal(((await after.json()) as { checks: Record<string, string> }).checks.store, 'failed');
    } finally {
      await srv.close();
    }
    assert.equal(swapped, undefined, 'close() stops following swaps');
  });
});

