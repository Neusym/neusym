import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { POINT_HARNESS_STEP } from '@nsym/contract-executor';
import { QUEUE_PORT, type QueueEngine } from '@nsym/contract-queue';
import { TASKS_PORT, type TasksPort } from '@nsym/contract-tasks';
import { POINT_ACTION_EXECUTE, TOOLS_PORT, isActionNotStarted, type ToolsPort } from '@nsym/contract-tools';
import inprocBusEngine from '@nsym/engine-bus-inproc';
import memoryQueueEngine from '@nsym/engine-queue-memory';
import memoryStoreEngine from '@nsym/engine-store-memory';
import tasksKit from '@nsym/kit-tasks';
import toolGatewayKit from '@nsym/kit-tool-gateway';
import { EMPTY_CONFIG_SCHEMA, type EngineDefinition, type KitDefinition } from '@nsym/sdk';
import { bootKitInIsolation } from '@nsym/testkit';
import resilienceKit, { CIRCUIT_OPEN_CODE } from '../src/index.js';

function engines(): Map<string, EngineDefinition> {
  return new Map<string, EngineDefinition>([
    ['store', memoryStoreEngine],
    ['bus', inprocBusEngine],
    ['queue', memoryQueueEngine],
  ]);
}

describe('@nsym/kit-resilience (retry, circuit-breaker, and run-lease guard)', () => {
  it('retries transient reads and keyed writes, skips unkeyed or retryable:false errors, and recovers breaker after quarantineMs', async () => {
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

    const h = await bootKitInIsolation(resilienceKit, {
      level: 'draft',
      engineDefinitions: engines(),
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

    // 3. Keyed write WITH opKey IS retried transiently unless retryable:false
    let keyedAttempts = 0;
    tools.registerTool({
      name: 'keyed_draft',
      description: 'Keyed draft',
      effect: 'draft',
      inputSchema: { type: 'object', additionalProperties: false, properties: { fatal: { type: 'boolean' } } },
      execute: (args) => {
        keyedAttempts++;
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

    const fatalRes = await tools.invoke(ctx, {
      toolName: 'keyed_draft',
      args: { fatal: true },
      opKey: 'op-2',
    });
    assert.equal(fatalRes.status, 'error');
    assert.equal(keyedAttempts, 3, 'retryable:false must stop after first attempt');
    await h.stop();
  });

  it('run-lease guard denies stale claimEpoch and expired queue lease on harness.step', async () => {
    const h = await bootKitInIsolation(resilienceKit, {
      engineDefinitions: engines(),
      extraKits: [tasksKit, toolGatewayKit],
      kitConfig: { taskQueue: 'tasks' },
    });
    const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
    const queue = h.kernel.requirePort<QueueEngine>(QUEUE_PORT);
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
