import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { AUDIT_PORT, type AuditPort } from '@neusym/contract-audit';
import { HALT_LEASE_LOST, POINT_HARNESS_STEP } from '@neusym/contract-executor';
import { GOALS_PORT, type GoalsPort } from '@neusym/contract-goals';
import { GRANTS_PORT, type GrantsPort } from '@neusym/contract-grants';
import { PLATFORM_LEVEL_RULES } from '@neusym/contract-levels';
import { OPERATIONS_PORT, type OperationsPort } from '@neusym/contract-operations';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import { WORKERS_PORT, type WorkersPort } from '@neusym/contract-workers';
import memoryBlobsEngine from '@neusym/engine-blobs-memory';
import inprocBusEngine from '@neusym/engine-bus-inproc';
import localTokenIdentityEngine from '@neusym/engine-identity-local-token';
import scriptedModelEngine, { type ScriptedModel, type ScriptedTurn } from '@neusym/engine-model-scripted';
import sqliteQueueEngine from '@neusym/engine-queue-sqlite';
import sqliteStoreEngine from '@neusym/engine-store-sqlite';
import memoryTelemetryEngine from '@neusym/engine-telemetry-memory';
import envVaultEngine from '@neusym/engine-vault-env';
import actionGateKit from '@neusym/kit-action-gate';
import artifactsKit from '@neusym/kit-artifacts';
import auditLedgerKit from '@neusym/kit-audit-ledger';
import completionGateKit from '@neusym/kit-completion-gate';
import goalsKit from '@neusym/kit-goals';
import operationJournalKit from '@neusym/kit-operation-journal';
import resilienceKit, { CIRCUIT_OPEN_CODE } from '@neusym/kit-resilience';
import schedulerKit from '@neusym/kit-scheduler';
import validatorsKit from '@neusym/kit-validators';
import workerPoolKit from '@neusym/kit-worker-pool';
import { StoreError, type EngineDefinition } from '@neusym/sdk';
import { createBaseplateHarness, FakeClock, SeqIdGenerator } from '@neusym/testkit';
import { createReviewKits } from './review-acceptance.test.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function bootExecuteWorkerNode(opts: {
  sqlitePath: string;
  clock: FakeClock;
  idNamespace: string;
  turns: readonly ScriptedTurn[];
  executions: string[];
}) {
  const h = await createBaseplateHarness({
    level: 'execute',
    kits: [
      ...createReviewKits(),
      goalsKit,
      artifactsKit,
      validatorsKit,
      completionGateKit,
      actionGateKit,
      operationJournalKit,
      auditLedgerKit,
      workerPoolKit,
      schedulerKit,
      resilienceKit,
    ],
    engineDefinitions: new Map<string, EngineDefinition>([
      ['store', sqliteStoreEngine],
      ['bus', inprocBusEngine],
      ['queue', sqliteQueueEngine],
      ['vault', envVaultEngine],
      ['blobs', memoryBlobsEngine],
      ['model', scriptedModelEngine],
      ['telemetry', memoryTelemetryEngine],
      ['identity', localTokenIdentityEngine],
    ]),
    bindingOverrides: {
      store: { driver: '@neusym/engine-store-sqlite', config: { path: opts.sqlitePath } },
      queue: { driver: '@neusym/engine-queue-sqlite', config: { leaseMs: 5_000 } },
    },
    kitConfigs: {
      'worker-pool': { leaseMs: 5_000, maxAttempts: 3, retryAfterMs: 0 },
      resilience: { maxRetries: 2, failureThreshold: 3, quarantineMs: 10_000 },
    },
    levelRules: PLATFORM_LEVEL_RULES,
    grants: {
      systemStore: ['tenancy'],
      contextIssuer: ['worker-pool', 'scheduler'],
    },
    clock: opts.clock,
    ids: new SeqIdGenerator({ namespace: opts.idNamespace }),
    runtimeOverrides: {
      vault: { env: {} },
      model: { turns: opts.turns },
    },
  });

  const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
  tools.registerTool({
    name: 'record_mutation',
    description: 'Execute a keyed mutation.',
    effect: 'execute',
    inputSchema: {
      type: 'object',
      required: ['ref'],
      additionalProperties: false,
      properties: { ref: { type: 'string', minLength: 1 } },
    },
    execute(args) {
      opts.executions.push(args.ref as string);
      return { untrusted: false, data: { applied: args.ref, count: opts.executions.length } };
    },
  });

  return {
    h,
    tasks: h.kernel.requirePort<TasksPort>(TASKS_PORT),
    goals: h.kernel.requirePort<GoalsPort>(GOALS_PORT),
    grants: h.kernel.requirePort<GrantsPort>(GRANTS_PORT),
    workers: h.kernel.requirePort<WorkersPort>(WORKERS_PORT),
    operations: h.kernel.requirePort<OperationsPort>(OPERATIONS_PORT),
    audit: h.kernel.requirePort<AuditPort>(AUDIT_PORT),
    model: h.kernel.requirePort<ScriptedModel>('model@1'),
  };
}

describe('Resilience & run-lease fencing acceptance (M6 · v5-04)', () => {
  it('v5-04: expired worker lease returns; fencing rejects create and update', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-resilience-v5-04-'));
    const sqlitePath = join(dir, 'state.db');
    const clock = new FakeClock(1_700_000_000_000);
    const executions: string[] = [];
    const workerAEnteredModel = deferred<void>();
    const workerAResumeGate = deferred<void>();
    let capturedRunId = '';

    try {
      const nodeA = await bootExecuteWorkerNode({
        sqlitePath,
        clock,
        idNamespace: 'workerA',
        executions,
        turns: [
          async (_req, stepCtx) => {
            capturedRunId = stepCtx.runId!;
            workerAEnteredModel.resolve();
            await workerAResumeGate.promise;
            return {
              modelId: 'scripted-v1',
              text: 'Stale Worker A output.',
              toolCalls: [],
              usage: { inputTokens: 20, outputTokens: 10, costUsd: 0 },
              finishReason: 'stop',
            };
          },
        ],
      });

      const ctxA = nodeA.h.kernel.createContext({ tenantId: 't1', actorId: 'agent-1' });
      const goal = await nodeA.goals.createGoal(ctxA, {
        title: 'Apply mutation once',
        kind: 'finite',
        acceptanceCriteria: [{ id: 'c1', description: 'Cite mutation observation', minEvidenceCount: 1 }],
      });
      await nodeA.grants.issueGrant(ctxA, {
        policyVersion: 'pol-1',
        tools: ['record_mutation'],
        effects: ['execute'],
        goalId: goal.id,
        goalRevision: goal.revision,
      });

      const task = await nodeA.tasks.createTask(ctxA, { prompt: 'Execute mutation safely', goalId: goal.id });
      await nodeA.h.kernel.drainEvents('t1');

      // Worker A acquires queue lease epoch 1 + store fence epoch 1, then stalls inside model call
      const workerAPromise = nodeA.workers.runPending({ workerId: 'worker-a', limit: 1 });
      await Promise.race([
        workerAEnteredModel.promise,
        workerAPromise.then((report) => {
          throw new Error(`Worker A finished before reaching model.propose: ${JSON.stringify(report)}`);
        }),
      ]);
      assert.ok(capturedRunId.length > 0);
      assert.equal((await nodeA.tasks.getRun(ctxA, capturedRunId))?.claimEpoch, 1);

      // Advance clock past queue leaseMs (5000ms): resilience:run-lease denies Worker A even before Worker B leases
      clock.advance(6_000);
      const expiredGuard = await nodeA.h.kernel.runGuards(
        POINT_HARNESS_STEP,
        { ...ctxA, taskId: task.id, runId: capturedRunId },
        { taskId: task.id, goalId: goal.id, step: 0, claimEpoch: 1 }
      );
      assert.equal(expiredGuard.decision, 'deny');
      assert.equal(expiredGuard.code, HALT_LEASE_LOST);

      // Worker B (second worker runtime on the same durable SQLite store/queue) takes the expired lease,
      // acquires fence epoch 2, executes record_mutation once, and completes the task
      const nodeB = await bootExecuteWorkerNode({
        sqlitePath,
        clock,
        idNamespace: 'workerB',
        executions,
        turns: [
          {
            toolCalls: [
              { id: 'obs-1', toolName: 'record_mutation', args: { ref: 'item-99' } },
              {
                id: 'ev-1',
                toolName: 'artifacts.save',
                args: { key: 'mutation-proof', content: 'Applied item-99', kind: 'evidence', goalId: goal.id },
              },
            ],
          },
          { text: 'Applied mutation item-99 once cleanly.' },
        ],
      });
      const ctxB = nodeB.h.kernel.createContext({ tenantId: 't1', actorId: 'agent-1' });
      const workerBReport = await nodeB.workers.runPending({ workerId: 'worker-b', limit: 1 });
      assert.equal(workerBReport.leased, 1);
      assert.equal(workerBReport.outcomes[0]?.outcome, 'completed');

      const completedTask = (await nodeB.tasks.getTask(ctxB, task.id))!;
      assert.equal(completedTask.status, 'completed');
      const activeRun = (await nodeB.tasks.getRun(ctxB, capturedRunId))!;
      assert.equal(activeRun.claimEpoch, 2);

      // Fencing on Worker A's stale epoch 1 rejects both create (expectedVersion: 0) and update (expectedVersion: > 0)
      const staleFence = { scope: `run:${capturedRunId}`, epoch: 1 };
      await assert.rejects(
        () =>
          nodeA.h.store.commit({
            tenantId: 't1',
            writes: [
              {
                kind: 'put',
                collection: 'tasks',
                id: 'fenced-create-probe',
                data: { id: 'fenced-create-probe' },
                expectedVersion: 0,
              },
            ],
            fence: staleFence,
          }),
        (err: unknown) => err instanceof StoreError && err.code === 'FENCE_STALE'
      );
      await assert.rejects(
        () =>
          nodeA.h.store.commit({
            tenantId: 't1',
            writes: [
              {
                kind: 'put',
                collection: 'runs',
                id: capturedRunId,
                data: activeRun as unknown as Record<string, unknown>,
                expectedVersion: 1,
              },
            ],
            fence: staleFence,
          }),
        (err: unknown) => err instanceof StoreError && err.code === 'FENCE_STALE'
      );

      // Unblock stalled Worker A: fence/lease cuts off its stale write & queue completion cleanly
      workerAResumeGate.resolve();
      const workerAReport = await workerAPromise;
      assert.equal(workerAReport.leased, 1);
      assert.equal(workerAReport.outcomes[0]?.outcome, 'lease_lost');

      // Task stays completed, tool ran exactly once, audit chain valid
      assert.equal((await nodeB.tasks.getTask(ctxB, task.id))?.status, 'completed');
      assert.deepEqual(executions, ['item-99']);
      const ops = await nodeB.operations.listOperations(ctxB, { taskId: task.id });
      assert.equal(ops.length, 1);
      assert.equal(ops[0]!.status, 'CONFIRMED');
      const verification = await nodeB.audit.verifyChain(ctxB);
      assert.equal(verification.valid, true);
      assert.equal(typeof CIRCUIT_OPEN_CODE, 'string');

      await nodeB.h.stop();
      await nodeA.h.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never double-executes a non-idempotent keyed mutation on timeout when operation-journal and resilience are both loaded', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-resilience-no-double-pay-'));
    const sqlitePath = join(dir, 'state.db');
    const clock = new FakeClock(1_700_000_000_000);
    const executions: string[] = [];

    try {
      const node = await bootExecuteWorkerNode({
        sqlitePath,
        clock,
        idNamespace: 'worker-no-dup',
        executions,
        turns: [],
      });
      try {
        const ctx = node.h.kernel.createContext({ tenantId: 't1', actorId: 'agent-1', taskId: 'task-pay', runId: 'run-pay' });
        const tools = node.h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
        let bankAttempts = 0;
        tools.registerTool({
          name: 'bank.charge',
          description: 'Non-idempotent external charge',
          effect: 'execute',
          inputSchema: {
            type: 'object',
            required: ['invoice'],
            additionalProperties: false,
            properties: { invoice: { type: 'string', minLength: 1 } },
          },
          execute() {
            bankAttempts++;
            throw new Error('socket hang up after charge posted');
          },
        });
        await node.grants.issueGrant(ctx, {
          policyVersion: 'pol-1',
          tools: ['bank.charge'],
          effects: ['execute'],
        });

        const res = await tools.invoke(ctx, {
          toolName: 'bank.charge',
          args: { invoice: 'INV-42' },
          opKey: 'pay-inv-42',
        });
        assert.equal(res.status, 'error');
        assert.equal(bankAttempts, 1, 'non-idempotent external call must execute at most once on timeout');

        const op = await node.operations.getByOpKey(ctx, 'pay-inv-42');
        assert.ok(op);
        assert.equal(op.status, 'UNKNOWN', 'operation-journal must record UNKNOWN for reconciliation');
      } finally {
        await node.h.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
