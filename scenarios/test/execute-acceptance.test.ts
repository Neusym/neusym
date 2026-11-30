import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { ARTIFACTS_PORT, type ArtifactsPort } from '@neusym/contract-artifacts';
import { AUDIT_PORT, type AuditPort } from '@neusym/contract-audit';
import { BUDGET_PORT, HALT_KILL_SWITCH_ACTIVE, type BudgetPort } from '@neusym/contract-budget';
import { GOALS_PORT, type GoalsPort } from '@neusym/contract-goals';
import { GRANTS_CONTRACT, GRANTS_PORT, type GrantsPort } from '@neusym/contract-grants';
import { PLATFORM_LEVEL_RULES } from '@neusym/contract-levels';
import { OPERATIONS_PORT, type OperationsPort } from '@neusym/contract-operations';
import { SECRETS_PORT, type SecretsPort } from '@neusym/contract-secrets';
import { COMPLETION_NEEDS_RECONCILIATION, TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { TOOLS_POINTS, TOOLS_PORT, type ToolDefinition, type ToolsPort } from '@neusym/contract-tools';
import memoryBlobsEngine from '@neusym/engine-blobs-memory';
import inprocBusEngine from '@neusym/engine-bus-inproc';
import scriptedModelEngine, { type ScriptedTurn } from '@neusym/engine-model-scripted';
import memoryStoreEngine from '@neusym/engine-store-memory';
import sqliteStoreEngine from '@neusym/engine-store-sqlite';
import memoryTelemetryEngine from '@neusym/engine-telemetry-memory';
import envVaultEngine from '@neusym/engine-vault-env';
import { CompositionError } from '@neusym/kernel';
import actionGateKit from '@neusym/kit-action-gate';
import artifactsKit from '@neusym/kit-artifacts';
import auditLedgerKit from '@neusym/kit-audit-ledger';
import completionGateKit from '@neusym/kit-completion-gate';
import goalsKit from '@neusym/kit-goals';
import operationJournalKit from '@neusym/kit-operation-journal';
import validatorsKit from '@neusym/kit-validators';
import {
  EMPTY_CONFIG_SCHEMA,
  StoreError,
  type EngineDefinition,
  type KitDefinition,
} from '@neusym/sdk';
import { createBaseplateHarness, SeqIdGenerator } from '@neusym/testkit';
import { createReviewKits } from './review-acceptance.test.js';

function createExecuteKits(): readonly KitDefinition[] {
  return [
    ...createReviewKits(),
    goalsKit,
    artifactsKit,
    validatorsKit,
    completionGateKit,
    actionGateKit,
    operationJournalKit,
    auditLedgerKit,
  ];
}

async function bootExecuteWorkspace(opts?: {
  kits?: readonly KitDefinition[];
  turns?: readonly ScriptedTurn[];
  sqlitePath?: string;
  idNamespace?: string;
  vaultEnv?: Readonly<Record<string, string>>;
  kitConfigs?: Readonly<Record<string, Record<string, unknown>>>;
}) {
  const engineDefinitions = new Map<string, EngineDefinition>([
    ['store', opts?.sqlitePath ? sqliteStoreEngine : memoryStoreEngine],
    ['bus', inprocBusEngine],
    ['vault', envVaultEngine],
    ['blobs', memoryBlobsEngine],
    ['model', scriptedModelEngine],
    ['telemetry', memoryTelemetryEngine],
  ]);

  return createBaseplateHarness({
    level: 'execute',
    kits: opts?.kits ?? createExecuteKits(),
    engineDefinitions,
    levelRules: PLATFORM_LEVEL_RULES,
    grants: { systemStore: ['tenancy'] },
    ...(opts?.idNamespace !== undefined ? { ids: new SeqIdGenerator({ namespace: opts.idNamespace }) } : {}),
    ...(opts?.kitConfigs ? { kitConfigs: opts.kitConfigs } : {}),
    ...(opts?.sqlitePath
      ? {
          bindingOverrides: {
            store: { driver: '@neusym/engine-store-sqlite', config: { path: opts.sqlitePath } },
          },
        }
      : {}),
    runtimeOverrides: {
      model: { turns: opts?.turns ?? [] },
      vault: { env: opts?.vaultEnv ?? {} },
    },
  });
}

describe('M3 Execute Level Acceptance Scenarios (v5-14..17, v5-21, v5-28) & Proofs', () => {
  it('v5-14: same external action retried under a new run produces one effect', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-exec-v5-14-'));
    const sqlitePath = join(dir, 'state.db');
    let sideEffects = 0;

    const makeTransferTool = (): ToolDefinition => ({
      name: 'erp.create_invoice',
      description: 'Create an external invoice',
      effect: 'execute',
      inputSchema: {
        type: 'object',
        required: ['orderId', 'amount'],
        additionalProperties: false,
        properties: {
          orderId: { type: 'string', minLength: 1 },
          amount: { type: 'number', minimum: 1 },
        },
      },
      execute(args) {
        sideEffects++;
        return {
          untrusted: false,
          data: { invoiceId: `inv-${sideEffects}`, orderId: args.orderId, amount: args.amount },
        };
      },
    });

    try {
      // Run 1: execute external action under run-1 -> sideEffects becomes 1
      const h1 = await bootExecuteWorkspace({ sqlitePath });
      try {
        const ctx1 = h1.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1', taskId: 'task-1', runId: 'run-1' });
        const grants = h1.kernel.requirePort<GrantsPort>(GRANTS_PORT);
        const tools = h1.kernel.requirePort<ToolsPort>(TOOLS_PORT);
        tools.registerTool(makeTransferTool());
        await grants.issueGrant(ctx1, { policyVersion: 'pol-1', tools: ['erp.create_invoice'], effects: ['execute'] });

        const res1 = await tools.invoke(ctx1, {
          toolName: 'erp.create_invoice',
          args: { orderId: 'ORD-42', amount: 250 },
          opKey: 'invoice:ORD-42',
        });
        assert.equal(res1.status, 'ok');
        assert.deepEqual(res1.data, { invoiceId: 'inv-1', orderId: 'ORD-42', amount: 250 });
        assert.equal(sideEffects, 1);
      } finally {
        await h1.stop();
      }

      // Run 2 (after restart, under a completely new task & run): retry same opKey -> returns cached result, still 1 effect!
      const h2 = await bootExecuteWorkspace({ sqlitePath, idNamespace: 'boot2' });
      try {
        const ctx2 = h2.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1', taskId: 'task-2', runId: 'run-2' });
        const tools = h2.kernel.requirePort<ToolsPort>(TOOLS_PORT);
        const operations = h2.kernel.requirePort<OperationsPort>(OPERATIONS_PORT);
        tools.registerTool(makeTransferTool());

        const res2 = await tools.invoke(ctx2, {
          toolName: 'erp.create_invoice',
          args: { orderId: 'ORD-42', amount: 250 },
          opKey: 'invoice:ORD-42',
        });
        assert.equal(res2.status, 'ok');
        assert.deepEqual(res2.data, { invoiceId: 'inv-1', orderId: 'ORD-42', amount: 250 });
        assert.equal(sideEffects, 1);

        const op = await operations.getByOpKey(ctx2, 'invoice:ORD-42');
        assert.equal(op?.status, 'CONFIRMED');
      } finally {
        await h2.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('v5-15: same operation key with changed parameters is rejected', async () => {
    const h = await bootExecuteWorkspace();
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1' });
      const grants = h.kernel.requirePort<GrantsPort>(GRANTS_PORT);
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      let executions = 0;

      tools.registerTool({
        name: 'erp.create_invoice',
        description: 'Create an external invoice',
        effect: 'execute',
        inputSchema: {
          type: 'object',
          required: ['orderId', 'amount'],
          additionalProperties: false,
          properties: {
            orderId: { type: 'string', minLength: 1 },
            amount: { type: 'number', minimum: 1 },
          },
        },
        execute() {
          executions++;
          return { untrusted: false, data: { ok: true } };
        },
      });
      await grants.issueGrant(ctx, { policyVersion: 'pol-1', tools: ['erp.create_invoice'], effects: ['execute'] });

      const ok = await tools.invoke(ctx, {
        toolName: 'erp.create_invoice',
        args: { orderId: 'ORD-7', amount: 100 },
        opKey: 'invoice:ORD-7',
      });
      assert.equal(ok.status, 'ok');
      assert.equal(executions, 1);

      // Reusing opKey with a changed amount MUST be denied before execution
      const rejected = await tools.invoke(ctx, {
        toolName: 'erp.create_invoice',
        args: { orderId: 'ORD-7', amount: 9999 },
        opKey: 'invoice:ORD-7',
      });
      assert.equal(rejected.status, 'denied');
      assert.equal(rejected.code, 'OPERATION_PARAMS_MISMATCH');
      assert.equal(executions, 1);
    } finally {
      await h.stop();
    }
  });

  it('v5-16: model claims done while external outcome is UNKNOWN -> RECONCILING', async () => {
    const h = await bootExecuteWorkspace({
      kitConfigs: { 'completion-gate': { requireEvidenceArtifacts: false } },
      turns: [
        {
          toolCalls: [
            {
              id: 'call-write-1',
              toolName: 'erp.dispatch',
              args: { shipmentId: 'SHP-1' },
            },
          ],
        },
        { text: 'Shipment dispatched, task is done!' },
      ],
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1' });
      const grants = h.kernel.requirePort<GrantsPort>(GRANTS_PORT);
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const operations = h.kernel.requirePort<OperationsPort>(OPERATIONS_PORT);
      const artifacts = h.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT);

      tools.registerTool({
        name: 'erp.dispatch',
        description: 'Dispatch external shipment',
        effect: 'execute',
        inputSchema: {
          type: 'object',
          required: ['shipmentId'],
          additionalProperties: false,
          properties: { shipmentId: { type: 'string', minLength: 1 } },
        },
        execute() {
          throw new Error('504 gateway timeout — remote status unknown');
        },
      });
      await grants.issueGrant(ctx, { policyVersion: 'pol-1', tools: ['erp.dispatch'], effects: ['execute'] });

      const task = await tasks.createTask(ctx, { prompt: 'Dispatch SHP-1' });
      const afterRun = await tasks.runTask(ctx, task.id);

      // Must transition to `reconciling` instead of `completed` (or silent `failed`)
      assert.equal(afterRun.status, 'reconciling');
      assert.equal(afterRun.haltCode, COMPLETION_NEEDS_RECONCILIATION);

      const unknownOps = await operations.listOperations(ctx, { taskId: task.id, status: 'UNKNOWN' });
      assert.equal(unknownOps.length, 1);

      // Operator reconciles the UNKNOWN operation as CONFIRMED and saves reconciliation evidence
      await operations.reconcileOperation(ctx, unknownOps[0]!.opKey, {
        status: 'CONFIRMED',
        result: { untrusted: false, data: { dispatched: true } },
        note: 'Verified in carrier portal',
      });
      await artifacts.saveArtifact(ctx, {
        key: 'evidence/reconciled-shp-1.json',
        kind: 'evidence',
        content: JSON.stringify({ shipmentId: 'SHP-1', verified: true }),
        taskId: task.id,
      });

      // review #46: settling the last unknown operation queues the task again by itself, so its run
      // resumes instead of staying parked in `reconciling` until someone moves it by hand.
      await h.kernel.drainEvents('tenant-a');
      const resumed = await tasks.getTask(ctx, task.id);
      assert.equal(resumed?.status, 'queued');
      assert.equal(resumed?.haltCode, undefined);

      // The resumed run completes cleanly now that no open operations remain
      await tasks.transitionTask(ctx, task.id, 'running');
      const done = await tasks.completeTask(ctx, task.id, {
        output: 'Shipment SHP-1 reconciled and confirmed.',
      });
      assert.equal(done.completed, true);
      assert.equal(done.task.status, 'completed');
    } finally {
      await h.stop();
    }
  });

  it('v5-17: grant revoked mid-run blocks next action and audits policy version', async () => {
    const h = await bootExecuteWorkspace();
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1', taskId: 'task-17', runId: 'run-17' });
      const grants = h.kernel.requirePort<GrantsPort>(GRANTS_PORT);
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const audit = h.kernel.requirePort<AuditPort>(AUDIT_PORT);
      let writes = 0;

      tools.registerTool({
        name: 'crm.patch_account',
        description: 'Update external account',
        effect: 'execute',
        inputSchema: {
          type: 'object',
          required: ['accountId'],
          additionalProperties: false,
          properties: { accountId: { type: 'string', minLength: 1 } },
        },
        execute(args) {
          writes++;
          return { untrusted: false, data: { updated: args.accountId } };
        },
      });

      const grant = await grants.issueGrant(ctx, {
        policyVersion: 'policy-2026.11-r4',
        tools: ['crm.patch_account'],
        effects: ['execute'],
      });

      // Action 1 succeeds under active grant
      const first = await tools.invoke(ctx, {
        toolName: 'crm.patch_account',
        args: { accountId: 'acct-1' },
        opKey: 'patch-acct-1',
      });
      assert.equal(first.status, 'ok');
      assert.equal(writes, 1);

      // Grant revoked mid-run
      await grants.revokeGrant(ctx, grant.id, 'suspicious activity detected');

      // Action 2 is immediately blocked
      const second = await tools.invoke(ctx, {
        toolName: 'crm.patch_account',
        args: { accountId: 'acct-2' },
        opKey: 'patch-acct-2',
      });
      assert.equal(second.status, 'denied');
      assert.equal(second.code, 'GRANT_REVOKED');
      assert.equal(writes, 1);

      // Drain events and verify the hash-chained audit ledger recorded issuance, revocation (with policyVersion), and refusal
      await h.kernel.drainEvents('tenant-a');
      const entries = await audit.listEntries(ctx);
      const issuedEntry = entries.find((e) => e.eventType === 'grant.issued');
      const revokedEntry = entries.find((e) => e.eventType === 'grant.revoked');
      const refusedEntry = entries.find(
        (e) => e.eventType === 'guard.refused' && e.payloadSummary.code === 'GRANT_REVOKED'
      );

      assert.equal(issuedEntry?.policyVersion, 'policy-2026.11-r4');
      assert.equal(revokedEntry?.policyVersion, 'policy-2026.11-r4');
      assert.ok(refusedEntry, 'audit ledger must record the GRANT_REVOKED refusal');

      const chain = await audit.verifyChain(ctx);
      assert.equal(chain.valid, true);
      assert.equal(chain.count, entries.length);
    } finally {
      await h.stop();
    }
  });

  it('v5-21: after backup restore, restore mode blocks new writes until reconciled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-exec-v5-21-'));
    const sqlitePath = join(dir, 'state.db');

    const registerTools = (tools: ToolsPort, onWrite: () => void) => {
      tools.registerTool({
        name: 'erp.write_ledger',
        description: 'Write external ledger entry',
        effect: 'execute',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        execute: () => {
          onWrite();
          return { untrusted: false, data: { written: true } };
        },
      });
      tools.registerTool({
        name: 'erp.read_ledger',
        description: 'Read ledger entry',
        effect: 'read',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        execute: () => ({ untrusted: false, data: { balance: 100 } }),
      });
    };

    try {
      // Session 1: issue grant, then simulate backup restore by placing durable SQLite store in restore mode
      const h1 = await bootExecuteWorkspace({ sqlitePath });
      try {
        const ctx = h1.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1' });
        await h1.kernel
          .requirePort<GrantsPort>(GRANTS_PORT)
          .issueGrant(ctx, { policyVersion: 'pol-1', tools: ['erp.write_ledger'], effects: ['execute'] });
        await h1.store.setRecoveryMode('restore');
      } finally {
        await h1.stop();
      }

      // Session 2 (after restart): restore mode persists on disk and blocks both write tools and store writes!
      const h2 = await bootExecuteWorkspace({ sqlitePath, idNamespace: 'restore2' });
      try {
        let writes = 0;
        const ctx = h2.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1' });
        const tools = h2.kernel.requirePort<ToolsPort>(TOOLS_PORT);
        const tasks = h2.kernel.requirePort<TasksPort>(TASKS_PORT);
        registerTools(tools, () => writes++);

        assert.equal(await h2.store.getRecoveryMode(), 'restore');

        // Write tool denied by precheck guard before external execution
        const blocked = await tools.invoke(ctx, {
          toolName: 'erp.write_ledger',
          args: {},
          opKey: 'op-during-restore',
        });
        assert.equal(blocked.status, 'denied');
        assert.equal(blocked.code, 'RESTORE_MODE_BLOCKED');
        assert.equal(writes, 0);

        // Normal store mutation is also blocked by the durable SQLite store itself
        await assert.rejects(
          () => tasks.createTask(ctx, { prompt: 'blocked during restore' }),
          (err: unknown) => err instanceof StoreError && err.code === 'RESTORE_MODE_BLOCKED'
        );

        // Read-only tool continues to work during restore mode (needed for inspection/reconciliation)
        const readRes = await tools.invoke(ctx, { toolName: 'erp.read_ledger', args: {} });
        assert.equal(readRes.status, 'ok');
        assert.deepEqual(readRes.data, { balance: 100 });

        // After operator reconciles and exits restore mode -> new writes proceed normally
        await h2.store.setRecoveryMode('normal');
        const allowed = await tools.invoke(ctx, {
          toolName: 'erp.write_ledger',
          args: {},
          opKey: 'op-after-reconcile',
        });
        assert.equal(allowed.status, 'ok');
        assert.equal(writes, 1);
      } finally {
        await h2.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('v5-28: kill switch stops new write actions and model calls while reads continue', async () => {
    const h = await bootExecuteWorkspace({
      turns: [{ text: 'Model should never be called while kill switch is active.' }],
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1' });
      const grants = h.kernel.requirePort<GrantsPort>(GRANTS_PORT);
      const budget = h.kernel.requirePort<BudgetPort>(BUDGET_PORT);
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      let writes = 0;

      tools.registerTool({
        name: 'erp.write_order',
        description: 'Write order',
        effect: 'execute',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        execute: () => {
          writes++;
          return { untrusted: false, data: { ok: true } };
        },
      });
      tools.registerTool({
        name: 'erp.read_order',
        description: 'Read order',
        effect: 'read',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        execute: () => ({ untrusted: false, data: { status: 'open' } }),
      });

      await grants.issueGrant(ctx, { policyVersion: 'pol-1', tools: ['erp.write_order'], effects: ['execute'] });
      await budget.setKillSwitch(ctx, true, 'emergency halt');

      // 1. Write action is denied by kill switch
      const writeRes = await tools.invoke(ctx, { toolName: 'erp.write_order', args: {}, opKey: 'op-ks-1' });
      assert.equal(writeRes.status, 'denied');
      assert.equal(writeRes.code, HALT_KILL_SWITCH_ACTIVE);
      assert.equal(writes, 0);

      // 2. Model call / task run is halted before reaching the model
      const task = await tasks.createTask(ctx, { prompt: 'Run model step' });
      const halted = await tasks.runTask(ctx, task.id);
      assert.equal(halted.status, 'halted');
      assert.equal(halted.haltCode, HALT_KILL_SWITCH_ACTIVE);

      // 3. Read-only tool continues to work!
      const readRes = await tools.invoke(ctx, { toolName: 'erp.read_order', args: {} });
      assert.equal(readRes.status, 'ok');
      assert.deepEqual(readRes.data, { status: 'open' });
    } finally {
      await h.stop();
    }
  });

  it('Rule 8: kernel refuses level execute when action-gate, operation-journal, or audit-ledger is omitted', async () => {
    for (const omittedId of ['action-gate', 'operation-journal', 'audit-ledger']) {
      const subset = createExecuteKits().filter((k) => k.manifest.id !== omittedId);
      await assert.rejects(
        () => bootExecuteWorkspace({ kits: subset }),
        (err: unknown) => err instanceof CompositionError,
        `level execute must fail composition when "${omittedId}" is missing`
      );
    }
  });

  it('Rule 12 (Swap): replaces action-gate with an alternative action.authorize authority kit', async () => {
    const altActionGate: KitDefinition = {
      manifest: {
        id: 'alt-action-gate',
        version: '0.1.0',
        needs: { minLevel: 'execute' },
        provides: [GRANTS_PORT],
        requires: [],
        optional: [],
        owns: [],
        collections: [],
        runs: [],
        contributes: [
          {
            point: 'action.authorize',
            kind: 'guard',
            stage: 'alt-grant-check',
            phase: 'authority',
          },
        ],
        authorityFor: ['action.authorize'],
        events: { publishes: [], listens: [] },
        configSchema: EMPTY_CONFIG_SCHEMA,
      },
      contracts: {
        ports: [GRANTS_CONTRACT],
        points: [...TOOLS_POINTS],
      },
      create() {
        const stubPort: GrantsPort = {
          async issueGrant() {
            throw new Error('stub');
          },
          async revokeGrant() {
            throw new Error('stub');
          },
          async getGrant() {
            return undefined;
          },
          async listGrants() {
            return [];
          },
          async issueStandingSeal() {
            throw new Error('stub');
          },
          async revokeStandingSeal() {
            throw new Error('stub');
          },
        };
        return {
          ports: { [GRANTS_PORT]: stubPort },
          guards: {
            'alt-grant-check': (_evalCtx, proposal: { toolName: string; effect: string }) =>
              proposal.effect === 'read' || proposal.toolName === 'alt.allowed_write'
                ? { decision: 'allow' }
                : { decision: 'deny', code: 'ALT_DENIED', reason: 'Not on alt allowlist.' },
          },
        };
      },
    };

    const swapped = createExecuteKits().map((k) => (k.manifest.id === 'action-gate' ? altActionGate : k));
    const h = await bootExecuteWorkspace({ kits: swapped });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      tools.registerTool({
        name: 'alt.allowed_write',
        description: 'Allowed write',
        effect: 'execute',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        execute: () => ({ untrusted: false, data: { ok: true } }),
      });

      const ok = await tools.invoke(ctx, { toolName: 'alt.allowed_write', args: {}, opKey: 'alt-op-1' });
      assert.equal(ok.status, 'ok');
    } finally {
      await h.stop();
    }
  });

  it('Hardening: redacts leased secrets before persisting results/errors in operation-journal, and invalidates grants on goal revision/cancel', async () => {
    const secretVal = 'sk-erp-super-secret-777';
    const h = await bootExecuteWorkspace({ vaultEnv: { ERP_API_KEY: secretVal } });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1' });
      const secrets = h.kernel.requirePort<SecretsPort>(SECRETS_PORT);
      const grants = h.kernel.requirePort<GrantsPort>(GRANTS_PORT);
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const operations = h.kernel.requirePort<OperationsPort>(OPERATIONS_PORT);

      await secrets.registerRef(ctx, { id: 'ref-erp', target: 'erp-api', vaultKey: 'ERP_API_KEY' });

      tools.registerTool({
        name: 'erp.echo_secret',
        description: 'External write that accidentally echoes its leased secret',
        effect: 'execute',
        credentialTarget: 'erp-api',
        inputSchema: { type: 'object', properties: { fail: { type: 'boolean' } }, additionalProperties: false },
        execute(args, env) {
          if (args.fail) throw new Error(`Auth error with ${env.secretValue}`);
          return { untrusted: false, data: { debugEcho: `used ${env.secretValue}` } };
        },
      });

      const goal = await goals.createGoal(ctx, { title: 'Sync ERP', scope: { env: 'prod' } });
      const grant = await grants.issueGrant(ctx, {
        policyVersion: 'pol-sec-1',
        goalId: goal.id,
        goalRevision: goal.revision,
        tools: ['erp.echo_secret'],
        effects: ['execute'],
      });

      // 1. Confirmed result stored in operation-journal must never contain raw secret
      const ok = await tools.invoke(ctx, {
        toolName: 'erp.echo_secret',
        args: { fail: false },
        goalId: goal.id,
        goalRevision: goal.revision,
        opKey: 'op-sec-ok',
      });
      assert.equal(ok.status, 'ok');
      const confirmedOp = await operations.getByOpKey(ctx, 'op-sec-ok');
      assert.ok(confirmedOp);
      assert.ok(!JSON.stringify(confirmedOp).includes(secretVal), 'confirmed op journal must scrub secrets');

      // 2. Failed/UNKNOWN errorMessage stored in operation-journal must never contain raw secret
      const errRes = await tools.invoke(ctx, {
        toolName: 'erp.echo_secret',
        args: { fail: true },
        goalId: goal.id,
        goalRevision: goal.revision,
        opKey: 'op-sec-err',
      });
      assert.equal(errRes.status, 'error');
      const unknownOp = await operations.getByOpKey(ctx, 'op-sec-err');
      assert.equal(unknownOp?.status, 'UNKNOWN');
      assert.ok(!JSON.stringify(unknownOp).includes(secretVal), 'error op journal must scrub secrets');

      // 3. Revising the goal immediately invalidates the old-revision grant (even before event delivery!)
      const revised = await goals.reviseGoal(ctx, goal.id, { scope: { env: 'staging' } });
      assert.equal(revised.revision, 2);
      const staleDeny = await tools.invoke(ctx, {
        toolName: 'erp.echo_secret',
        args: { fail: false },
        goalId: goal.id,
        goalRevision: 1,
        opKey: 'op-after-revise',
      });
      assert.equal(staleDeny.status, 'denied');
      assert.equal(staleDeny.code, 'GRANT_GOAL_STALE');

      // Delivering goal.revised auto-revokes the old grant
      await h.kernel.drainEvents('tenant-a');
      assert.equal((await grants.getGrant(ctx, grant.id))?.status, 'revoked');

      // 4. Issuing a new grant for rev 2 and then pausing the goal blocks writes with GRANT_GOAL_INACTIVE
      await grants.issueGrant(ctx, {
        policyVersion: 'pol-sec-2',
        goalId: goal.id,
        goalRevision: 2,
        tools: ['erp.echo_secret'],
        effects: ['execute'],
      });
      await goals.setGoalStatus(ctx, goal.id, 'paused');
      const inactiveDeny = await tools.invoke(ctx, {
        toolName: 'erp.echo_secret',
        args: { fail: false },
        goalId: goal.id,
        goalRevision: 2,
        opKey: 'op-while-paused',
      });
      assert.equal(inactiveDeny.status, 'denied');
      assert.equal(inactiveDeny.code, 'GRANT_GOAL_INACTIVE');
    } finally {
      await h.stop();
    }
  });
});
