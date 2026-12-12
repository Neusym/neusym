import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { CODE_CLI_PROVIDER_LIMIT } from '@neusym/contract-cli-harness';
import { EVENT_MODEL_LIMIT_REACHED, type ModelLimitReachedPayload } from '@neusym/contract-executor';
import { ModelError } from '@neusym/contract-model';
import { QUEUE_PORT, type QueueDriver } from '@neusym/contract-queue';
import { POINT_TASK_COMPLETE, TASKS_POINTS, TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { taskQueueForRole, WORKERS_PORT, type WorkersPort } from '@neusym/contract-workers';
import memoryBlobsDriver from '@neusym/driver-blobs-memory';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import acpCliHarnessDriver from '@neusym/driver-cli-harness-acp';
import memoryQueueDriver from '@neusym/driver-queue-memory';
import processRunnerDriver from '@neusym/driver-runner-process';
import scriptedModelDriver, { type ScriptedModel } from '@neusym/driver-model-scripted';
import memoryStoreDriver from '@neusym/driver-store-memory';
import artifactsKit from '@neusym/kit-artifacts';
import cliExecutorKit from '@neusym/kit-cli-executor';
import harnessKit from '@neusym/kit-harness';
import toolGatewayKit from '@neusym/kit-tool-gateway';
import tasksKit from '@neusym/kit-tasks';
import workerPoolKit from '@neusym/kit-worker-pool';
import { EMPTY_CONFIG_SCHEMA, type DriverDefinition, type KitDefinition } from '@neusym/sdk';
import { createBaseplateHarness } from '@neusym/testkit';

// A model provider's limit, as the ACP driver recognises it from the operator's signals, puts the
// task back in the queue until the reset: the worker pool leases it no earlier, its attempts are not
// used up, and it then runs and completes as the same task.

const repoRoot = path.resolve(import.meta.dirname, '../../..');
const mockAcpAgent = path.resolve(repoRoot, 'drivers/cli-harness/acp/test/mock-acp-agent.mjs');

const allowCompleteKit: KitDefinition = {
  manifest: {
    id: 'allow-complete',
    version: '0.1.0',
    needs: { minLevel: 'draft' },
    provides: [],
    requires: [],
    optional: [],
    owns: [],
    collections: [],
    runs: [],
    authorityFor: [POINT_TASK_COMPLETE],
    contributes: [{ point: POINT_TASK_COMPLETE, kind: 'guard', stage: 'allow', phase: 'authority' }],
    events: { publishes: [], listens: [] },
    configSchema: EMPTY_CONFIG_SCHEMA,
  },
  contracts: { points: TASKS_POINTS },
  create: () => ({ guards: { allow: () => ({ decision: 'allow' as const }) } }),
};

describe('A provider limit pauses runs until it resets (worker pool, cli-executor, ACP driver)', () => {
  it('waits for the reset time past the backoff ceiling, keeps the attempts, and holds the queued runs back without a turn', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'neusym-limit-wait-'));
    const baseDir = path.join(tmpRoot, 'base');
    fs.mkdirSync(baseDir, { recursive: true });
    fs.writeFileSync(path.join(baseDir, 'README.md'), 'base\n');
    const errorFile = path.join(tmpRoot, 'limit.json');
    const h = await createBaseplateHarness({
      level: 'draft',
      levelRules: [],
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['blobs', memoryBlobsDriver],
        ['queue', memoryQueueDriver],
        ['runner', processRunnerDriver],
        ['cli-harness', acpCliHarnessDriver],
      ]),
      bindingOverrides: {
        runner: { config: { testOnly: true, sessionRootDir: path.join(tmpRoot, 'sessions'), workspaces: { repo: { baseDir } } } },
        'cli-harness': {
          config: {
            adapters: {
              default: {
                command: process.execPath,
                args: [mockAcpAgent],
                staticEnv: { MOCK_ACP_PROMPT_ERROR_FILE: errorFile, MOCK_ACP_WRITE_FILE: 'out.txt' },
                limitSignals: {
                  errorCodes: [-32003],
                  errorDataFields: [{ path: 'errorKind', values: ['rate_limit'] }],
                  resetTimeFields: ['resetsAt', 'rateLimit.resetsAt'],
                },
              },
            },
          },
        },
      },
      kits: [tasksKit, artifactsKit, cliExecutorKit, workerPoolKit, allowCompleteKit],
      grants: { contextIssuer: ['worker-pool'] },
      kitConfigs: {
        'cli-executor': { defaultSession: { workspace: 'repo' } },
        // A short backoff ceiling: the reset, hours away, must still be waited out.
        'worker-pool': { maxAttempts: 2, retryAfterMs: 1_000, maxRetryAfterMs: 60_000, concurrency: 1 },
      },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const workers = h.kernel.requirePort<WorkersPort>(WORKERS_PORT);
      const queue = h.kernel.requirePort<QueueDriver>(QUEUE_PORT);
      const resetsAtMs = h.clock.nowMs() + 3 * 3_600_000;
      fs.writeFileSync(
        errorFile,
        JSON.stringify({ code: -32603, message: 'Internal error: limit', data: { errorKind: 'rate_limit', rateLimit: { resetsAt: resetsAtMs / 1000 } } })
      );

      const first = await tasks.createTask(ctx, { prompt: 'first' });
      await h.kernel.drainEvents('t1');
      const firstPass = await workers.runPending({ tenantId: 't1' });
      assert.deepEqual(firstPass.outcomes.map((o) => o.outcome), ['queued']);
      const limited = await tasks.getTask(ctx, first.id);
      assert.deepEqual([limited?.status, limited?.haltCode, limited?.notBefore], ['queued', CODE_CLI_PROVIDER_LIMIT, new Date(resetsAtMs).toISOString()]);
      assert.equal((await h.store.readEvents({ tenantId: 't1', types: [EVENT_MODEL_LIMIT_REACHED] })).length, 1);

      // A second task queued during the limit opens no session: its turn would only meet the limit.
      const second = await tasks.createTask(ctx, { prompt: 'second' });
      await h.kernel.drainEvents('t1');
      const secondPass = await workers.runPending({ tenantId: 't1' });
      assert.deepEqual(secondPass.outcomes.map((o) => [o.taskId, o.outcome]), [[second.id, 'queued']]);
      assert.equal((await tasks.getTask(ctx, second.id))?.notBefore, new Date(resetsAtMs).toISOString());
      const secondRun = (await tasks.getLatestRunForTask(ctx, second.id))!;
      assert.equal(secondRun.checkpoint.usage, undefined, 'no turn was taken for it');

      // Neither is leased before the reset, however long past the backoff ceiling.
      for (const untilMs of [resetsAtMs - 2 * 3_600_000, resetsAtMs - 60_000, resetsAtMs - 1_000]) {
        h.clock.advance(untilMs - h.clock.nowMs());
        assert.equal((await workers.runPending({ tenantId: 't1' })).leased, 0, `nothing is leased ${resetsAtMs - untilMs} ms before the reset`);
      }

      // The limit lifts at the reset: both run and complete, as the same tasks, with attempts to spare.
      fs.rmSync(errorFile);
      h.clock.advance(resetsAtMs + 1 - h.clock.nowMs());
      const afterReset = await workers.runPending({ tenantId: 't1', refill: true });
      assert.deepEqual(afterReset.outcomes.map((o) => o.outcome).sort(), ['completed', 'completed']);
      for (const t of [first, second]) {
        const done = await tasks.getTask(ctx, t.id);
        assert.deepEqual([done?.status, done?.notBefore], ['completed', undefined]);
      }
      const jobs = await queue.listJobs(taskQueueForRole(undefined), { tenantId: 't1' });
      assert.ok(jobs.every((j) => j.attempts <= 1), `limit requeues used no attempt: ${JSON.stringify(jobs.map((j) => j.attempts))}`);
      assert.equal((await h.store.readEvents({ tenantId: 't1', types: [EVENT_MODEL_LIMIT_REACHED] })).length, 1, 'one event per limit');
    } finally {
      await h.stop();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("a harness run whose model call meets a provider limit waits for the provider's Retry-After instead of failing", async () => {
    const h = await createBaseplateHarness({
      level: 'draft',
      levelRules: [],
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['queue', memoryQueueDriver],
        ['model', scriptedModelDriver],
      ]),
      kits: [tasksKit, toolGatewayKit, harnessKit, workerPoolKit, allowCompleteKit],
      grants: { contextIssuer: ['worker-pool'] },
      kitConfigs: { 'worker-pool': { maxAttempts: 2, retryAfterMs: 1_000, maxRetryAfterMs: 60_000, concurrency: 1 } },
      runtimeOverrides: {
        model: {
          turns: [
            () => {
              throw new ModelError('429 Too Many Requests', { code: 'MODEL_RATE_LIMITED', retryable: true, statusCode: 429, retryAfterMs: 2 * 3_600_000 });
            },
          ],
        },
      },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const workers = h.kernel.requirePort<WorkersPort>(WORKERS_PORT);
      const model = h.kernel.requirePort<ScriptedModel>('model@1');
      const resetAt = new Date(h.clock.nowMs() + 2 * 3_600_000).toISOString();

      const first = await tasks.createTask(ctx, { prompt: 'first' });
      await h.kernel.drainEvents('t1');
      await workers.runPending({ tenantId: 't1' });
      const limited = (await tasks.getTask(ctx, first.id))!;
      assert.deepEqual([limited.status, limited.haltCode, limited.notBefore], ['queued', 'MODEL_RATE_LIMITED', resetAt]);
      const events = await h.store.readEvents({ tenantId: 't1', types: [EVENT_MODEL_LIMIT_REACHED] });
      assert.deepEqual(
        events.map((e) => [(e.payload as ModelLimitReachedPayload).code, (e.payload as ModelLimitReachedPayload).waitUntil]),
        [['MODEL_RATE_LIMITED', resetAt]]
      );

      // A run queued meanwhile waits without calling the model.
      const second = await tasks.createTask(ctx, { prompt: 'second' });
      await h.kernel.drainEvents('t1');
      await workers.runPending({ tenantId: 't1' });
      assert.deepEqual([(await tasks.getTask(ctx, second.id))?.status, (await tasks.getTask(ctx, second.id))?.notBefore], ['queued', resetAt]);
      // The model's only turn was the refusal: a call from the held-back run would have found none
      // and failed it, so its queued state shows it never called.
      assert.equal(model.getCalls().length, 0);

      h.clock.advance(2 * 3_600_000 - 1_000);
      assert.equal((await workers.runPending({ tenantId: 't1' })).leased, 0, 'nothing before the reset');
      h.clock.advance(1_001);
      model.enqueue({ text: 'first done' }, { text: 'second done' });
      for (let i = 0; i < 2; i++) await workers.runPending({ tenantId: 't1', refill: true });
      for (const t of [first, second]) assert.equal((await tasks.getTask(ctx, t.id))?.status, 'completed', t.prompt);
      assert.equal((await h.store.readEvents({ tenantId: 't1', types: [EVENT_MODEL_LIMIT_REACHED] })).length, 1);
    } finally {
      await h.stop();
    }
  });
});
