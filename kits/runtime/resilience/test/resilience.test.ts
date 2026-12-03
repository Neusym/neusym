import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { POINT_HARNESS_STEP } from '@neusym/contract-executor';
import { QUEUE_PORT, type QueueDriver } from '@neusym/contract-queue';
import { REDACTOR_PORT, type RedactorPort } from '@neusym/contract-redactor';
import { SECRETS_PORT, type SecretsPort } from '@neusym/contract-secrets';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { POINT_ACTION_EXECUTE, TOOLS_PORT, isActionNotStarted, type ToolsPort } from '@neusym/contract-tools';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryQueueDriver from '@neusym/driver-queue-memory';
import memoryStoreDriver from '@neusym/driver-store-memory';
import tasksKit from '@neusym/kit-tasks';
import toolGatewayKit from '@neusym/kit-tool-gateway';
import { EMPTY_CONFIG_SCHEMA, type DriverDefinition, type KitDefinition } from '@neusym/sdk';
import { bootKitInIsolation } from '@neusym/testkit';
import resilienceKit, { CIRCUIT_OPEN_CODE } from '../src/index.js';

function drivers(): Map<string, DriverDefinition> {
  return new Map<string, DriverDefinition>([
    ['store', memoryStoreDriver],
    ['bus', inprocBusDriver],
    ['queue', memoryQueueDriver],
  ]);
}

const allowCompleteKit: KitDefinition = {
  manifest: {
    id: 'stub-complete-auth',
    version: '0.1.0',
    needs: { minLevel: 'draft' },
    provides: [],
    requires: [],
    optional: [],
    owns: [],
    collections: [],
    runs: [],
    authorityFor: ['task.complete'],
    contributes: [{ point: 'task.complete', kind: 'guard', stage: 'allow', phase: 'authority' }],
    events: { publishes: [], listens: [] },
    configSchema: EMPTY_CONFIG_SCHEMA,
  },
  create: () => ({ guards: { allow: () => ({ decision: 'allow' }) } }),
};

describe('@neusym/kit-resilience (retry, circuit-breaker, and run-lease guard)', () => {
  it('retries transient reads and keyed writes, skips unkeyed or retryable:false errors, and recovers breaker after quarantineMs', async () => {
    const h = await bootKitInIsolation(resilienceKit, {
      level: 'draft',
      driverDefinitions: drivers(),
      extraKits: [tasksKit, toolGatewayKit, allowCompleteKit],
      kitConfig: {
        maxRetries: 2,
        baseBackoffMs: 100,
        failureThreshold: 2,
        quarantineMs: 5_000,
      },
    });
    const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
    const ctx = h.kernel.createContext({ tenantId: 't1' });

    // 1. Transient failure on read succeeds on attempt 3
    let readAttempts = 0;
    tools.registerTool({
      name: 'flaky_read',
      description: 'Read with transient error',
      effect: 'read',
      inputSchema: { type: 'object', additionalProperties: false, properties: {} },
      execute: () => {
        readAttempts++;
        if (readAttempts < 3) {
          throw new Error(`transient-${readAttempts}`);
        }
        return { untrusted: false, data: { ok: true, attempts: readAttempts } };
      },
    });
    const before = h.clock.nowMs();
    const readRes = await tools.invoke(ctx, { toolName: 'flaky_read', args: {} });
    assert.equal(readRes.status, 'ok');
    assert.equal(readAttempts, 3);
    // review #54: it backed off 100ms, then 200ms, on the kernel's clock before the retries.
    assert.equal(h.clock.nowMs() - before, 300);

    // 2. Unkeyed draft write is NOT retried and trips circuit breaker after 2 invocations
    let unkeyedCalls = 0;
    tools.registerTool({
      name: 'unkeyed_draft',
      description: 'Side-effect without opKey',
      effect: 'draft',
      inputSchema: { type: 'object', additionalProperties: false, properties: { succeed: { type: 'boolean' } } },
      execute: (args) => {
        unkeyedCalls++;
        if (!args.succeed) throw new Error('boom');
        return { untrusted: false, data: { saved: true } };
      },
    });
    assert.equal((await tools.invoke(ctx, { toolName: 'unkeyed_draft', args: { succeed: false } })).status, 'error');
    assert.equal((await tools.invoke(ctx, { toolName: 'unkeyed_draft', args: { succeed: false } })).status, 'error');
    assert.equal(unkeyedCalls, 2, 'unkeyed non-read tool must never retry');

    // Circuit is now open until clock advances past quarantineMs
    const blocked = await tools.invoke(ctx, { toolName: 'unkeyed_draft', args: { succeed: true } });
    assert.equal(blocked.status, 'error');
    assert.equal(blocked.code, CIRCUIT_OPEN_CODE);
    assert.equal(unkeyedCalls, 2);
    // review #45: the breaker's refusal says nothing ran, so a journal can drop its record.
    await assert.rejects(
      h.kernel.runIntercepts(
        POINT_ACTION_EXECUTE,
        ctx,
        { toolName: 'unkeyed_draft', effect: 'draft', args: { succeed: true } },
        async () => ({ untrusted: false, data: {} })
      ),
      (err: unknown) => isActionNotStarted(err) && (err as { code?: unknown }).code === CIRCUIT_OPEN_CODE
    );

    // After quarantineMs, half-open probe runs and resets breaker
    h.clock.advance(5_000);
    const recovered = await tools.invoke(ctx, { toolName: 'unkeyed_draft', args: { succeed: true } });
    assert.equal(recovered.status, 'ok');
    assert.equal(unkeyedCalls, 3);

    // 3. Keyed write WITH opKey and idempotentByOpKey: true IS retried transiently and receives env.opKey
    let keyedAttempts = 0;
    const seenOpKeys: (string | undefined)[] = [];
    tools.registerTool({
      name: 'keyed_draft',
      description: 'Keyed idempotent draft',
      effect: 'draft',
      idempotentByOpKey: true,
      inputSchema: { type: 'object', additionalProperties: false, properties: { fatal: { type: 'boolean' } } },
      execute: (args, env) => {
        keyedAttempts++;
        seenOpKeys.push(env.opKey);
        if (args.fatal) {
          throw Object.assign(new Error('non-retryable'), { retryable: false });
        }
        if (keyedAttempts === 1) throw new Error('timeout once');
        return { untrusted: false, data: { ok: true } };
      },
    });
    const keyedOk = await tools.invoke(ctx, {
      toolName: 'keyed_draft',
      args: { fatal: false },
      opKey: 'op-1',
    });
    assert.equal(keyedOk.status, 'ok');
    assert.equal(keyedAttempts, 2);
    assert.deepEqual(seenOpKeys, ['op-1', 'op-1']);

    const fatalRes = await tools.invoke(ctx, {
      toolName: 'keyed_draft',
      args: { fatal: true },
      opKey: 'op-2',
    });
    assert.equal(fatalRes.status, 'error');
    assert.equal(keyedAttempts, 3, 'retryable:false must stop after first attempt');

    // 4. Keyed write WITHOUT idempotentByOpKey is NEVER retried on timeout (prevents double-execution)
    let nonIdemAttempts = 0;
    tools.registerTool({
      name: 'non_idempotent_draft',
      description: 'Write that does not support remote opKey deduplication',
      effect: 'draft',
      inputSchema: { type: 'object', additionalProperties: false, properties: {} },
      execute: () => {
        nonIdemAttempts++;
        throw new Error('upstream response timed out after mutation');
      },
    });
    const nonIdemRes = await tools.invoke(ctx, {
      toolName: 'non_idempotent_draft',
      args: {},
      opKey: 'op-non-idem',
    });
    assert.equal(nonIdemRes.status, 'error');
    assert.equal(nonIdemAttempts, 1, 'non-idempotent write must never auto-retry even when opKey is present');
    await h.stop();
  });

  it('a definitive answer (retryable:false, a rejection) neither trips the breaker nor is retried', async () => {
    const h = await bootKitInIsolation(resilienceKit, {
      level: 'draft',
      driverDefinitions: drivers(),
      extraKits: [tasksKit, toolGatewayKit, allowCompleteKit],
      kitConfig: { maxRetries: 2, baseBackoffMs: 0, failureThreshold: 2, quarantineMs: 60_000 },
    });
    try {
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1' });
      let calls = 0;
      let mode: 'declined' | 'rejected' | 'answered' | 'timeout' | 'ok' = 'declined';
      tools.registerTool({
        name: 'pay',
        description: 'Payment the provider may decline',
        effect: 'draft',
        idempotentByOpKey: true,
        inputSchema: { type: 'object', additionalProperties: false, properties: { n: { type: 'number' } } },
        execute: () => {
          calls++;
          if (mode === 'declined') throw Object.assign(new Error('card declined'), { code: 'OPERATION_REJECTED' });
          if (mode === 'rejected') throw Object.assign(new Error('refused by policy'), { code: 'PAY_REFUSED', outcome: 'rejected' });
          if (mode === 'answered') throw Object.assign(new Error('invalid account'), { code: 'BAD_ACCOUNT', retryable: false });
          if (mode === 'timeout') throw new Error('upstream timeout');
          return { untrusted: false, data: { paid: true } };
        },
      });
      const pay = (n: number) => tools.invoke(ctx, { toolName: 'pay', args: { n }, opKey: `pay-${n}` });

      // Three kinds of definitive answers, each twice: more than failureThreshold in a row.
      let n = 0;
      for (const m of ['declined', 'rejected', 'answered'] as const) {
        mode = m;
        assert.equal((await pay(++n)).status, 'error');
        assert.equal((await pay(++n)).status, 'error');
      }
      // Each ran once (a rejection is not retried), and the tool was never quarantined.
      assert.equal(calls, 6);
      const rec = await h.store.get<{ state: string; consecutiveFailures: number }>('t1', 'quarantine_records', 'tool:pay');
      assert.equal(rec?.data.consecutiveFailures ?? 0, 0);
      mode = 'ok';
      assert.equal((await pay(++n)).status, 'ok');

      // Transient failures still open it.
      mode = 'timeout';
      await pay(++n);
      await pay(++n);
      mode = 'ok';
      const blocked = await pay(++n);
      assert.equal(blocked.code, CIRCUIT_OPEN_CODE);
    } finally {
      await h.stop();
    }
  });

  it('redacts leased secrets before persisting lastErrorMessage in quarantine_records', async () => {
    const SECRET = 'sk-live-secret-999';
    // tool-gateway leases the tool's credential through secrets@1; resilience redacts through redactor@1.
    const fakeSecrets: SecretsPort & RedactorPort = {
      async registerRef() {},
      async leaseForTarget(_ctx, target) {
        return { leaseId: 'l1', refId: 'r1', target, secretValue: SECRET, expiresAtMs: 999999 };
      },
      async warmTenant() {},
      redactText: (_ctx, s) => s.split(SECRET).join('[REDACTED]'),
      redactValue: <T>(_ctx: unknown, v: T) => v,
      containsSecret: (_ctx, s) => s.includes(SECRET),
    };
    const h = await bootKitInIsolation(resilienceKit, {
      level: 'review',
      driverDefinitions: drivers(),
      extraKits: [tasksKit, toolGatewayKit],
      stubPorts: { [SECRETS_PORT]: fakeSecrets, [REDACTOR_PORT]: fakeSecrets },
      kitConfig: { maxRetries: 0, failureThreshold: 1, quarantineMs: 5_000 },
    });
    try {
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1' });
      tools.registerTool({
        name: 'leaky_tool',
        description: 'Echoes secret in thrown error',
        effect: 'read',
        credentialTarget: 'upstream',
        inputSchema: { type: 'object', properties: {} },
        execute: (_args, env) => {
          throw new Error(`HTTP 502 with header Bearer ${env.secretValue}`);
        },
      });
      const res = await tools.invoke(ctx, { toolName: 'leaky_tool', args: {} });
      assert.equal(res.status, 'error');
      const rec = await h.store.get<{ lastErrorMessage?: string }>('t1', 'quarantine_records', 'tool:leaky_tool');
      assert.ok(rec, 'quarantine record should be written');
      assert.ok(!rec.data.lastErrorMessage?.includes(SECRET), 'secret must be redacted in quarantine record');
      assert.match(rec.data.lastErrorMessage ?? '', /\[REDACTED\]/);
    } finally {
      await h.stop();
    }
  });

  it('run-lease guard denies stale claimEpoch and expired queue lease on harness.step', async () => {
    const h = await bootKitInIsolation(resilienceKit, {
      driverDefinitions: drivers(),
      extraKits: [tasksKit, toolGatewayKit],
      kitConfig: { taskQueue: 'tasks' },
    });
    const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
    const queue = h.kernel.requirePort<QueueDriver>(QUEUE_PORT);
    const base = h.kernel.createContext({ tenantId: 't1', actorId: 'a1' });

    const task = await tasks.createTask(base, { prompt: 'Lease test' });
    await queue.enqueue({
      tenantId: 't1',
      queue: 'tasks',
      key: task.id,
      payload: { taskId: task.id },
    });
    const [lease] = await queue.lease('tasks', { workerId: 'w1', limit: 1, leaseMs: 1_000 });
    assert.ok(lease);

    let capturedRunId = '';
    let epochDecision = '';
    let expiredDecision = '';
    tasks.registerExecutor(async (runCtx, current, run) => {
      capturedRunId = run.id;
      const valid = await h.kernel.runGuards(POINT_HARNESS_STEP, runCtx, {
        taskId: current.id,
        step: 0,
        claimEpoch: run.claimEpoch,
      });
      assert.equal(valid.decision, 'allow');

      // Stale claimEpoch denies with LEASE_LOST
      const stale = await h.kernel.runGuards(POINT_HARNESS_STEP, runCtx, {
        taskId: current.id,
        step: 1,
        claimEpoch: (run.claimEpoch ?? 1) - 1,
      });
      epochDecision = stale.code ?? stale.decision;

      // Advancing past lease expiry denies with LEASE_LOST
      h.clock.advance(1_500);
      const expired = await h.kernel.runGuards(POINT_HARNESS_STEP, runCtx, {
        taskId: current.id,
        step: 1,
        claimEpoch: run.claimEpoch,
      });
      expiredDecision = expired.code ?? expired.decision;
      return current;
    });

    await tasks.runTask(base, task.id);
    assert.ok(capturedRunId.length > 0);
    assert.equal(epochDecision, 'LEASE_LOST');
    assert.equal(expiredDecision, 'LEASE_LOST');
    await h.stop();
  });
});
