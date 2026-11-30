import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { BUDGET_PORT, type BudgetPort } from '@neusym/contract-budget';
import { GOALS_PORT, type GoalsPort } from '@neusym/contract-goals';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import { WORKERS_PORT, type WorkersPort } from '@neusym/contract-workers';
import memoryBlobsEngine from '@neusym/engine-blobs-memory';
import inprocBusEngine from '@neusym/engine-bus-inproc';
import scriptedCliHarnessEngine from '@neusym/engine-cli-harness-scripted';
import memoryQueueEngine from '@neusym/engine-queue-memory';
import processRunnerEngine from '@neusym/engine-runner-process';
import memoryStoreEngine from '@neusym/engine-store-memory';
import envVaultEngine from '@neusym/engine-vault-env';
import artifactsKit from '@neusym/kit-artifacts';
import budgetKit from '@neusym/kit-budget';
import cliExecutorKit from '@neusym/kit-cli-executor';
import completionGateKit from '@neusym/kit-completion-gate';
import goalsKit from '@neusym/kit-goals';
import injectionGuardKit from '@neusym/kit-injection-guard';
import procedureExecutorKit from '@neusym/kit-procedure-executor';
import secretsKit from '@neusym/kit-secrets';
import tasksKit from '@neusym/kit-tasks';
import tenancyKit from '@neusym/kit-tenancy';
import toolGatewayKit from '@neusym/kit-tool-gateway';
import validatorsKit from '@neusym/kit-validators';
import workerPoolKit from '@neusym/kit-worker-pool';
import type { EngineDefinition } from '@neusym/sdk';
import { createBaseplateHarness } from '@neusym/testkit';

// Parallel runs of one goal share its budget scope, so every run's `harness.step` guard updates the
// same ledger document. The kernel retries a guard commit that loses a compare-and-set race only a
// few times, then refuses with GUARD_COMMIT_CONFLICT. That refusal is transient: the run must be
// requeued and retried, never halted.
describe('parallel runs sharing one budget scope', () => {
  it('cli-executor: six runs of one goal at once all complete, none halted by GUARD_COMMIT_CONFLICT', async () => {
    const N = 6;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'neusym-guard-contention-'));
    const baseDir = path.join(tmp, 'base');
    fs.mkdirSync(baseDir, { recursive: true });
    fs.writeFileSync(path.join(baseDir, 'README.md'), 'base\n');
    const h = await createBaseplateHarness({
      level: 'draft',
      engineDefinitions: new Map<string, EngineDefinition>([
        ['store', memoryStoreEngine],
        ['bus', inprocBusEngine],
        ['queue', memoryQueueEngine],
        ['vault', envVaultEngine],
        ['blobs', memoryBlobsEngine],
        ['runner', processRunnerEngine],
        ['cli-harness', scriptedCliHarnessEngine],
      ]),
      bindingOverrides: {
        runner: { config: { testOnly: true, sessionRootDir: path.join(tmp, 'sessions'), workspaces: { repo: { baseDir } } } },
      },
      runtimeOverrides: {
        'cli-harness': { defaultRun: { delayMs: 10, result: { status: 'ok', output: 'done', exitCode: 0 } } },
      },
      kits: [
        tenancyKit,
        secretsKit,
        injectionGuardKit,
        budgetKit,
        toolGatewayKit,
        tasksKit,
        goalsKit,
        artifactsKit,
        validatorsKit,
        completionGateKit,
        cliExecutorKit,
        workerPoolKit,
      ],
      grants: { systemStore: ['tenancy'], contextIssuer: ['worker-pool'] },
      kitConfigs: {
        'cli-executor': { defaultSession: { workspace: 'repo' } },
        'worker-pool': { concurrency: N, retryAfterMs: 0, maxRetryAfterMs: 0 },
      },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'op' });
      const goal = await h.kernel.requirePort<GoalsPort>(GOALS_PORT).createGoal(ctx, {
        title: 'parallel builds',
        kind: 'finite',
        requireEvidence: false,
      });
      await h.kernel.requirePort<BudgetPort>(BUDGET_PORT).setScopeBudget(ctx, goal.id, { maxCostUsd: 100 });
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const ids: string[] = [];
      for (let i = 0; i < N; i++) ids.push((await tasks.createTask(ctx, { prompt: `build ${i}`, goalId: goal.id })).id);

      const workers = h.kernel.requirePort<WorkersPort>(WORKERS_PORT);
      for (let round = 0; round < 20; round++) {
        await h.kernel.settleEvents();
        await h.kernel.drainEvents('t1');
        const report = await workers.runPending({ tenantId: 't1' });
        if (report.leased === 0) break;
      }

      const finished = await Promise.all(ids.map((id) => tasks.getTask(ctx, id)));
      const halted = finished.filter((t) => t?.status !== 'completed').map((t) => `${t?.id}: ${t?.status} ${t?.haltCode ?? ''}`);
      assert.deepEqual(halted, [], 'every parallel run completes');
    } finally {
      await h.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('procedure-executor: six procedure runs of one goal at once all complete; each tool runs exactly once', async () => {
    const N = 6;
    const h = await createBaseplateHarness({
      level: 'draft',
      engineDefinitions: new Map<string, EngineDefinition>([
        ['store', memoryStoreEngine],
        ['bus', inprocBusEngine],
        ['queue', memoryQueueEngine],
        ['vault', envVaultEngine],
        ['blobs', memoryBlobsEngine],
      ]),
      kits: [
        tenancyKit,
        secretsKit,
        injectionGuardKit,
        budgetKit,
        toolGatewayKit,
        tasksKit,
        goalsKit,
        artifactsKit,
        validatorsKit,
        completionGateKit,
        procedureExecutorKit,
        workerPoolKit,
      ],
      grants: { systemStore: ['tenancy'], contextIssuer: ['worker-pool'] },
      kitConfigs: {
        'procedure-executor': { defaultTool: 'contention.check' },
        'worker-pool': { concurrency: N, retryAfterMs: 0, maxRetryAfterMs: 0 },
      },
    });
    try {
      const executed: string[] = [];
      h.kernel.requirePort<ToolsPort>(TOOLS_PORT).registerTool({
        name: 'contention.check',
        description: 'A check every parallel verification runs',
        effect: 'read',
        inputSchema: { type: 'object', properties: {} },
        async execute(_args, env) {
          executed.push(env.ctx.taskId ?? '?');
          await new Promise((r) => setTimeout(r, 5));
          return { data: { passed: true }, untrusted: false };
        },
      });
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'op' });
      const goal = await h.kernel.requirePort<GoalsPort>(GOALS_PORT).createGoal(ctx, {
        title: 'parallel verifications',
        kind: 'finite',
        requireEvidence: false,
      });
      await h.kernel.requirePort<BudgetPort>(BUDGET_PORT).setScopeBudget(ctx, goal.id, { maxCostUsd: 100 });
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const ids: string[] = [];
      for (let i = 0; i < N; i++) ids.push((await tasks.createTask(ctx, { prompt: `verify ${i}`, goalId: goal.id })).id);

      const workers = h.kernel.requirePort<WorkersPort>(WORKERS_PORT);
      for (let round = 0; round < 20; round++) {
        await h.kernel.settleEvents();
        await h.kernel.drainEvents('t1');
        const report = await workers.runPending({ tenantId: 't1' });
        if (report.leased === 0) break;
      }

      const finished = await Promise.all(ids.map((id) => tasks.getTask(ctx, id)));
      const notDone = finished.filter((t) => t?.status !== 'completed').map((t) => `${t?.id}: ${t?.status} ${t?.haltCode ?? ''}`);
      assert.deepEqual(notDone, [], 'every parallel run completes');
      assert.deepEqual([...executed].sort(), [...ids].sort(), 'each task ran its tool exactly once');
    } finally {
      await h.stop();
    }
  });
});
