import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { INTAKE_PORT, type IntakePort } from '@neusym/contract-intake';
import { SCHEDULER_PORT, TIMER_SIGNAL_KIND, type SchedulerPort } from '@neusym/contract-scheduler';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { TIMERS_PORT, type TimersPort } from '@neusym/contract-timers';
import { WORKERS_PORT, type WorkersPort } from '@neusym/contract-workers';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import scriptedModelDriver from '@neusym/driver-model-scripted';
import sqliteQueueDriver from '@neusym/driver-queue-sqlite';
import sqliteStoreDriver from '@neusym/driver-store-sqlite';
import memoryTelemetryDriver from '@neusym/driver-telemetry-memory';
import envVaultDriver from '@neusym/driver-vault-env';
import schedulerKit from '@neusym/kit-scheduler';
import workerPoolKit from '@neusym/kit-worker-pool';
import type { DriverDefinition } from '@neusym/sdk';
import { createBaseplateHarness, FakeClock, SeqIdGenerator } from '@neusym/testkit';
import { createReviewKits } from './review-acceptance.test.js';

describe('Priority Queue, Tenant-Fair Leasing, Cross-Process Wake Origin & Drain', () => {
  it('jumps urgent priority-95 tasks ahead of 50 low-priority tasks and isolates noisy tenants', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-wp11-fair-'));
    const dbPath = join(dir, 'state.db');

    const h = await createBaseplateHarness({
      level: 'review',
      kits: [...createReviewKits().filter((k) => k.manifest.id !== 'harness'), workerPoolKit],
      grants: { systemStore: ['tenancy'], contextIssuer: ['worker-pool'] },
      kitConfigs: {
        'worker-pool': {
          concurrency: 4,
          perTenantMaxConcurrency: 1,
          fairness: 'tenant_round_robin',
        },
      },
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', sqliteStoreDriver],
        ['bus', inprocBusDriver],
        ['queue', sqliteQueueDriver],
        ['model', scriptedModelDriver],
        ['telemetry', memoryTelemetryDriver],
        ['vault', envVaultDriver],
      ]),
      bindingOverrides: {
        store: { config: { path: dbPath } },
      },
    });

    try {
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const workers = h.kernel.requirePort<WorkersPort>(WORKERS_PORT);
      const executionOrder: string[] = [];

      tasks.registerExecutor(async (ctx, task) => {
        executionOrder.push(task.id);
        const done = await tasks.completeTask(ctx, task.id, { output: `done:${task.id}` });
        return done.task;
      });

      const noisyCtx = h.kernel.createContext({ tenantId: 'tenant-noisy', actorId: 'actor-n' });
      const quietCtx = h.kernel.createContext({ tenantId: 'tenant-quiet', actorId: 'actor-q' });

      for (let i = 1; i <= 50; i++) {
        await tasks.createTask(noisyCtx, {
          id: `low-${String(i).padStart(2, '0')}`,
          prompt: `Low priority task ${i}`,
          urgency: 'low',
        });
      }
      await tasks.createTask(quietCtx, {
        id: 'quiet-normal-1',
        prompt: 'Quiet normal task',
        urgency: 'normal',
      });
      await tasks.createTask(quietCtx, {
        id: 'urgent-critical-1',
        prompt: 'Critical incident task',
        urgency: 'critical',
      });
      await h.kernel.drainEvents('tenant-noisy');
      await h.kernel.drainEvents('tenant-quiet');

      const firstBatch = await workers.runPending({ limit: 2 });
      assert.equal(firstBatch.leased, 2);
      assert.equal(executionOrder[0], 'urgent-critical-1');
      assert.equal(executionOrder[1], 'low-01');

      const secondBatch = await workers.runPending({ limit: 2 });
      assert.equal(secondBatch.leased, 2);
      assert.ok(executionOrder.slice(2, 4).includes('quiet-normal-1'));
      assert.ok(executionOrder.slice(2, 4).includes('low-02'));
    } finally {
      await h.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves wake origin across separate worker processes sharing SQLite and enforces intake rate/debounce + drain', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-wp11-twin-'));
    const dbPath = join(dir, 'shared.db');
    const sharedClock = new FakeClock();
    const sharedIds = new SeqIdGenerator();

    const bootNode = () =>
      createBaseplateHarness({
        level: 'review',
        clock: sharedClock,
        ids: sharedIds,
        kits: [...createReviewKits().filter((k) => k.manifest.id !== 'harness'), schedulerKit, workerPoolKit],
        grants: { systemStore: ['tenancy'], contextIssuer: ['worker-pool', 'scheduler'] },
        kitConfigs: {
          intake: {
            producerRateLimit: {
              maxPerWindow: 2,
              windowMs: 60_000,
              debounceMs: 500,
            },
          },
          'worker-pool': {
            concurrency: 2,
          },
        },
        driverDefinitions: new Map<string, DriverDefinition>([
          ['store', sqliteStoreDriver],
          ['bus', inprocBusDriver],
          ['queue', sqliteQueueDriver],
          ['model', scriptedModelDriver],
          ['telemetry', memoryTelemetryDriver],
          ['vault', envVaultDriver],
        ]),
        bindingOverrides: {
          store: { config: { path: dbPath } },
        },
      });

    const nodeA = await bootNode();
    const nodeB = await bootNode();

    try {
      const intakeA = nodeA.kernel.requirePort<IntakePort>(INTAKE_PORT);
      const ctxRate = nodeA.kernel.createContext({ tenantId: 'tenant-rate', actorId: 'user-r' });
      await intakeA.registerTrustedProducer(ctxRate, 'webhook-1', 'secret-1');

      // 1. Intake debounce & rate limit check
      const adm1 = await intakeA.admit(ctxRate, {
        source: 'webhook-1',
        eventId: 'ev-1',
        declaredTenantId: 'tenant-rate',
        producerToken: 'secret-1',
        debounceKey: 'subject-a',
        prompt: 'First webhook',
      });
      assert.equal(adm1.status, 'accepted');

      const debounced = await intakeA.admit(ctxRate, {
        source: 'webhook-1',
        eventId: 'ev-2',
        declaredTenantId: 'tenant-rate',
        producerToken: 'secret-1',
        debounceKey: 'subject-a',
        prompt: 'Burst duplicate intent',
      });
      assert.equal(debounced.status, 'rejected_guard');
      assert.equal(debounced.code, 'DEBOUNCED');

      sharedClock.advance(600);
      const adm2 = await intakeA.admit(ctxRate, {
        source: 'webhook-1',
        eventId: 'ev-3',
        declaredTenantId: 'tenant-rate',
        producerToken: 'secret-1',
        debounceKey: 'subject-a',
        prompt: 'Second allowed webhook',
      });
      assert.equal(adm2.status, 'accepted');

      sharedClock.advance(600);
      const rateLimited = await intakeA.admit(ctxRate, {
        source: 'webhook-1',
        eventId: 'ev-4',
        declaredTenantId: 'tenant-rate',
        producerToken: 'secret-1',
        debounceKey: 'subject-a',
        prompt: 'Third in window -> rate limited',
      });
      assert.equal(rateLimited.status, 'rejected_guard');
      assert.equal(rateLimited.code, 'RATE_LIMITED');

      // 2. Cross-process wake origin preservation on tenant-cross:
      // Node B holds a running task lease while Node A fires a timer waking the task!
      const ctxCross = nodeA.kernel.createContext({
        tenantId: 'tenant-cross',
        actorId: 'user-1',
        traceId: 'tr-initial',
      });
      const tasksA = nodeA.kernel.requirePort<TasksPort>(TASKS_PORT);
      const schedulerA = nodeA.kernel.requirePort<SchedulerPort>(SCHEDULER_PORT);
      const timersA = nodeA.kernel.requirePort<TimersPort>(TIMERS_PORT);
      const tasksB = nodeB.kernel.requirePort<TasksPort>(TASKS_PORT);
      const workersB = nodeB.kernel.requirePort<WorkersPort>(WORKERS_PORT);

      const created = await tasksA.createTask(ctxCross, {
        id: 'cross-proc-task',
        prompt: 'Park then wake across nodes',
      });
      await nodeA.kernel.drainEvents('tenant-cross');

      const timer = await schedulerA.scheduleTimer(
        nodeA.kernel.createContext({ tenantId: 'tenant-cross', actorId: 'user-1', traceId: 'tr-wake-from-node-a' }),
        { id: 'tmr-cross-1', delayMs: 1000, taskId: created.id, purpose: 'cross-wake' }
      );
      await nodeA.kernel.drainEvents('tenant-cross');

      let releaseFirstStep!: () => void;
      const firstStepGate = new Promise<void>((r) => (releaseFirstStep = r));
      let enteredFirstStep!: () => void;
      const onEntered = new Promise<void>((r) => (enteredFirstStep = r));
      const observedTraceIds: string[] = [];

      tasksB.registerExecutor(async (runCtx, task) => {
        observedTraceIds.push(runCtx.traceId);
        if (!task.signal) {
          const parked = await tasksB.transitionTask(runCtx, task.id, 'waiting', {
            waitingFor: { kind: TIMER_SIGNAL_KIND, ref: timer.id },
          });
          enteredFirstStep();
          await firstStepGate;
          return parked;
        }
        return (await tasksB.completeTask(runCtx, task.id, { output: 'resumed-across-processes' })).task;
      });

      // Node B leases the job for tenant-cross and holds the open lease at firstStepGate
      const runBPromise = workersB.runPending({ limit: 1, tenantId: 'tenant-cross' });
      await onEntered;

      // Meanwhile on Node A: timer fires, emitting signal.resolved -> tasks transitions to queued ->
      // worker-pool on Node A sees deduplicated open job and persists wake origin in SQLite `worker_wake_origins`!
      sharedClock.advance(1000);
      const fired = await timersA.fireDue({ tenantId: 'tenant-cross' });
      assert.equal(fired.leased, 1);
      await nodeA.kernel.drainEvents('tenant-cross');

      // Let Node B release the first lease and immediately lease & execute the woken task on Node B!
      releaseFirstStep();
      await runBPromise;
      const secondRun = await workersB.runPending({ limit: 1, tenantId: 'tenant-cross' });
      assert.equal(secondRun.leased, 1);
      const finalTask = await tasksB.getTask(nodeB.kernel.createContext({ tenantId: 'tenant-cross' }), created.id);
      assert.equal(finalTask?.status, 'completed');
      assert.equal(observedTraceIds[1], 'tr-wake-from-node-a');

      // 3. Drain prevents any further leasing cleanly
      const drained = await workersB.drain!({ timeoutMs: 1000 });
      assert.equal(drained.drained, true);
      assert.equal(drained.remainingInFlight, 0);
      await tasksA.createTask(ctxCross, { id: 'post-drain-task', prompt: 'Should stay on queue' });
      await nodeA.kernel.drainEvents('tenant-cross');
      const afterDrain = await workersB.runPending({ limit: 5, tenantId: 'tenant-cross' });
      assert.equal(afterDrain.leased, 0);
    } finally {
      await nodeA.stop();
      await nodeB.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
