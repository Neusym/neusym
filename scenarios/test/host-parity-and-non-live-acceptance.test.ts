import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { executeCommand, openWorkspace } from '@neusym/cli';
import { GRANTS_PORT, type GrantsPort } from '@neusym/contract-grants';
import { PLATFORM_LEVEL_RULES } from '@neusym/contract-levels';
import { OPERATIONS_PORT, type OperationsPort } from '@neusym/contract-operations';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import memoryBlobsDriver from '@neusym/driver-blobs-memory';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import scriptedModelDriver from '@neusym/driver-model-scripted';
import cliNotifierDriver from '@neusym/driver-notifier-cli';
import memoryStoreDriver from '@neusym/driver-store-memory';
import memoryTelemetryDriver from '@neusym/driver-telemetry-memory';
import envVaultDriver from '@neusym/driver-vault-env';
import actionGateKit from '@neusym/kit-action-gate';
import artifactsKit from '@neusym/kit-artifacts';
import auditLedgerKit from '@neusym/kit-audit-ledger';
import budgetKit from '@neusym/kit-budget';
import completionGateKit from '@neusym/kit-completion-gate';
import goalsKit from '@neusym/kit-goals';
import harnessKit from '@neusym/kit-harness';
import injectionGuardKit from '@neusym/kit-injection-guard';
import operationJournalKit from '@neusym/kit-operation-journal';
import secretsKit from '@neusym/kit-secrets';
import tasksKit from '@neusym/kit-tasks';
import tenancyKit from '@neusym/kit-tenancy';
import toolGatewayKit from '@neusym/kit-tool-gateway';
import validatorsKit from '@neusym/kit-validators';
import type { DriverDefinition } from '@neusym/sdk';
import { createOperatorServer, openServerWorkspace } from '@neusym/server';
import { createBaseplateHarness } from '@neusym/testkit';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));

const drivers = () =>
  new Map<string, DriverDefinition>([
    ['store', memoryStoreDriver],
    ['bus', inprocBusDriver],
    ['vault', envVaultDriver],
    ['model', scriptedModelDriver],
    ['telemetry', memoryTelemetryDriver],
  ]);

describe('host parity: the CLI and the server admit work through intake alike', () => {
  it('refuse and rate-limit the same prompts with the same codes, and create the same tasks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-host-parity-'));
    const kits = ['intake', 'tasks', 'harness', 'tool-gateway', 'secrets', 'budget', 'tenancy', 'injection-guard'].map(
      (id) => `@neusym/kit-${id}@0.1.0`
    );
    writeFileSync(
      join(dir, 'workspace.json'),
      JSON.stringify({
        level: 'review',
        profile: 'test',
        kits,
        grants: { systemStore: ['tenancy'] },
        kitConfigs: {
          tasks: { allowedCreateRoles: ['coder'] },
          // Each host's producer may admit two prompts an hour.
          intake: { producerRateLimit: { maxPerWindow: 2, windowMs: 3_600_000 } },
        },
      })
    );
    // A role tasks@1 may not create, then plain prompts until the producer's limit refuses one.
    const asked: readonly { readonly prompt: string; readonly role?: string }[] = [
      { prompt: 'publish it', role: 'publisher' },
      { prompt: 'say done' },
      { prompt: 'say done' },
      { prompt: 'say done' },
    ];
    const runtimeOverrides = { model: { turns: [{ text: 'done' }, { text: 'done' }, { text: 'done' }] } };
    try {
      // The CLI: `neusym run`.
      const cliOutcomes: string[] = [];
      let cliTasks: number;
      const session = await openWorkspace(dir, { fallbackRoot: REPO_ROOT, env: {}, runtimeOverrides });
      try {
        for (const { prompt, role } of asked) {
          try {
            const ran = await executeCommand(session, 'run', [...prompt.split(' '), ...(role ? ['--role', role] : []), '--json']);
            cliOutcomes.push((JSON.parse(ran.stdout) as { task: { status: string } }).task.status);
          } catch (err) {
            cliOutcomes.push(String((err as { code?: unknown }).code));
          }
        }
        cliTasks = (await session.port<TasksPort>(TASKS_PORT)!.listTasks!(session.newContext(), {})).length;
      } finally {
        await session.close();
      }

      // The server: POST /tasks, run at once.
      const serverOutcomes: string[] = [];
      const ws = await openServerWorkspace(dir, { fallbackRoot: REPO_ROOT, env: {}, runtimeOverrides });
      const server = createOperatorServer({
        kernel: ws.kernel,
        tokens: { 'tok-op': { tenantId: 't1', actorId: 'ops-1', roles: ['operator'] } },
      });
      const { url } = await server.listen(0, '127.0.0.1');
      let serverTasks: number;
      try {
        for (const { prompt, role } of asked) {
          const res = await fetch(`${url}/tasks`, {
            method: 'POST',
            headers: { authorization: 'Bearer tok-op', 'content-type': 'application/json' },
            body: JSON.stringify({ prompt, ...(role ? { workerRole: role } : {}), run: true }),
          });
          const body = (await res.json()) as { task?: { status: string }; error?: string };
          serverOutcomes.push(res.ok ? body.task!.status : String(body.error));
        }
        const listed = await fetch(`${url}/tasks`, { headers: { authorization: 'Bearer tok-op' } });
        serverTasks = ((await listed.json()) as { tasks: unknown[] }).tasks.length;
      } finally {
        await server.close();
        await ws.close();
      }

      assert.deepEqual(serverOutcomes, cliOutcomes, 'both hosts answer each prompt alike');
      assert.equal(cliOutcomes[0], 'WORKER_ROLE_NOT_CREATABLE');
      assert.ok(cliOutcomes.includes('completed'));
      assert.equal(cliOutcomes.at(-1), 'RATE_LIMITED');
      assert.equal(serverTasks, cliTasks, 'a refused prompt creates a task on neither host');
      assert.equal(cliTasks, cliOutcomes.filter((o) => o === 'completed').length);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('non-live work through real kits: writes are refused and never journaled, reads run live', () => {
  it('an execute workspace refuses draft and execute calls in shadow and simulation mode, journals none, and runs reads live', async () => {
    // The kits an execute-level workspace runs a write through: the action gate, the tool gateway and
    // the operation journal among them.
    const h = await createBaseplateHarness({
      level: 'execute',
      driverDefinitions: new Map<string, DriverDefinition>([
        ...drivers(),
        ['blobs', memoryBlobsDriver],
        ['notifier', cliNotifierDriver],
      ]),
      kits: [
        tenancyKit,
        secretsKit,
        injectionGuardKit,
        budgetKit,
        toolGatewayKit,
        tasksKit,
        harnessKit,
        goalsKit,
        artifactsKit,
        validatorsKit,
        completionGateKit,
        actionGateKit,
        operationJournalKit,
        auditLedgerKit,
      ],
      levelRules: PLATFORM_LEVEL_RULES,
      grants: { systemStore: ['tenancy'] },
      runtimeOverrides: { model: { turns: [] }, vault: { env: {} } },
      kitConfigs: { 'completion-gate': { requireEvidenceArtifacts: false } },
    });
    try {
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const operations = h.kernel.requirePort<OperationsPort>(OPERATIONS_PORT);
      const setup = h.kernel.createContext({ tenantId: 't1', actorId: 'agent-1' });
      // Granted, so the action gate lets each write through to its execution in every mode.
      await h.kernel.requirePort<GrantsPort>(GRANTS_PORT).issueGrant(setup, { tools: ['ledger.draft', 'ledger.execute'], effects: ['draft', 'execute'] });
      const ran: string[] = [];
      for (const effect of ['read', 'draft', 'execute'] as const) {
        tools.registerTool({
          name: `ledger.${effect}`,
          description: `A ${effect} tool`,
          effect,
          inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
          execute: (_args, env) => {
            ran.push(`${env.ctx.mode ?? 'live'}:${effect}`);
            return { data: { done: effect }, untrusted: false };
          },
        });
      }

      for (const mode of ['shadow', 'simulation'] as const) {
        const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'agent-1', taskId: `task-${mode}`, runId: `run-${mode}`, mode });
        for (const effect of ['draft', 'execute'] as const) {
          const res = await tools.invoke(ctx, { toolName: `ledger.${effect}`, args: { id: 'l1' }, opKey: `op-${mode}-${effect}` });
          assert.equal(res.status, 'error', `${mode} ${effect}: ${res.status} ${res.code}`);
          assert.equal(res.code, 'SHADOW_SIDE_EFFECT_BLOCKED');
          assert.equal(await operations.getByOpKey(ctx, `op-${mode}-${effect}`), undefined, `${mode} ${effect} left no journal record`);
        }
        const read = await tools.invoke(ctx, { toolName: 'ledger.read', args: { id: 'l1' } });
        assert.equal(read.status, 'ok', `${mode} read: ${read.code}`);
        assert.deepEqual(read.data, { done: 'read' });
      }
      assert.deepEqual(ran, ['shadow:read', 'simulation:read'], 'no write ran outside live work');

      // The same write in live work runs and is journaled.
      const live = h.kernel.createContext({ tenantId: 't1', actorId: 'agent-1', taskId: 'task-live', runId: 'run-live' });
      const wrote = await tools.invoke(live, { toolName: 'ledger.execute', args: { id: 'l1' }, opKey: 'op-live-execute' });
      assert.equal(wrote.status, 'ok', `live execute: ${wrote.code}`);
      assert.equal(ran.at(-1), 'live:execute');
      assert.ok(await operations.getByOpKey(live, 'op-live-execute'), 'the live write is journaled');
    } finally {
      await h.stop();
    }
  });
});
