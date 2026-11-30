import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { GRANTS_PORT, type GrantsPort } from '@neusym/contract-grants';
import { GOALS_PORT, type GoalsPort } from '@neusym/contract-goals';
import { NOTIFIER_PORT, type NotifierEngine } from '@neusym/contract-notifier';
import { OPERATIONS_PORT, type OperationsPort } from '@neusym/contract-operations';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import memoryBlobsEngine from '@neusym/engine-blobs-memory';
import inprocBusEngine from '@neusym/engine-bus-inproc';
import scriptedModelEngine from '@neusym/engine-model-scripted';
import cliNotifierEngine from '@neusym/engine-notifier-cli';
import memoryStoreEngine from '@neusym/engine-store-memory';
import memoryTelemetryEngine from '@neusym/engine-telemetry-memory';
import envVaultEngine from '@neusym/engine-vault-env';
import actionGateKit from '@neusym/kit-action-gate';
import artifactsKit from '@neusym/kit-artifacts';
import auditLedgerKit from '@neusym/kit-audit-ledger';
import completionGateKit from '@neusym/kit-completion-gate';
import goalsKit from '@neusym/kit-goals';
import operationJournalKit from '@neusym/kit-operation-journal';
import validatorsKit from '@neusym/kit-validators';
import type { EngineDefinition } from '@neusym/sdk';
import { createBaseplateHarness } from '@neusym/testkit';
import { createReviewKits } from './review-acceptance.test.js';

describe('WP 1.2: Autonomous UNKNOWN Operation Reconciliation via probeOperation', () => {
  it('auto-reconciles UNKNOWN to CONFIRMED/REJECTED, wakes reconciling tasks, and escalates exhausted probes', async () => {
    const h = await createBaseplateHarness({
      level: 'execute',
      kits: [
        ...createReviewKits().filter((k) => k.manifest.id !== 'harness'),
        goalsKit,
        artifactsKit,
        validatorsKit,
        completionGateKit,
        actionGateKit,
        operationJournalKit,
        auditLedgerKit,
      ],
      grants: { systemStore: ['tenancy'] },
      kitConfigs: {
        'completion-gate': {
          requireEvidenceArtifacts: false,
        },
        'operation-journal': {
          probeBaseDelayMs: 1000,
          probeMaxDelayMs: 8000,
          maxProbeAttempts: 3,
        },
        'tool-gateway': {
          declassificationAllowlist: ['ledger.post_declassified'],
        },
      },
      engineDefinitions: new Map<string, EngineDefinition>([
        ['store', memoryStoreEngine],
        ['bus', inprocBusEngine],
        ['blobs', memoryBlobsEngine],
        ['notifier', cliNotifierEngine],
        ['model', scriptedModelEngine],
        ['telemetry', memoryTelemetryEngine],
        ['vault', envVaultEngine],
      ]),
    });

    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-1', actorId: 'agent-1' });
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const grants = h.kernel.requirePort<GrantsPort>(GRANTS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const operations = h.kernel.requirePort<OperationsPort>(OPERATIONS_PORT);
      const notifier = h.kernel.requirePort<NotifierEngine>(NOTIFIER_PORT);

      const goal = await goals.createGoal(ctx, {
        id: 'goal-reconcile',
        title: 'Settle remote ledger transfers',
        requireEvidence: false,
        acceptanceCriteria: [{ id: 'ac-1', description: 'Settle entry', minEvidenceCount: 0 }],
      });
      await grants.issueGrant(ctx, {
        id: 'grant-ledger',
        goalId: goal.id,
        goalRevision: goal.revision,
        tools: ['ledger.post', 'ledger.post_declassified', 'ledger.stuck'],
        effects: ['execute'],
      });

      const remoteLedger = new Map<string, 'PENDING' | 'CONFIRMED' | 'REJECTED'>();

      tools.registerTool({
        name: 'ledger.post',
        description: 'Posts an entry to external ledger (untrusted probe default).',
        effect: 'execute',
        inputSchema: {
          type: 'object',
          required: ['entryId'],
          additionalProperties: false,
          properties: { entryId: { type: 'string', minLength: 1 } },
        },
        execute() {
          throw new Error('socket hang up after write');
        },
        probeOperation(input) {
          const st = remoteLedger.get(input.opKey) ?? 'PENDING';
          if (st === 'CONFIRMED') return { status: 'CONFIRMED', data: { settledEntry: input.args.entryId } };
          if (st === 'REJECTED') return { status: 'REJECTED', errorCode: 'INSUFFICIENT_BALANCE', reason: 'Insufficient balance' };
          return { status: 'PENDING', reason: 'Awaiting upstream clearing' };
        },
      });

      tools.registerTool({
        name: 'ledger.post_declassified',
        description: 'Posts an entry with bounded allowlisted probe declassification.',
        effect: 'execute',
        inputSchema: {
          type: 'object',
          required: ['entryId'],
          additionalProperties: false,
          properties: { entryId: { type: 'string', minLength: 1 } },
        },
        probeDeclassifies: {
          outputSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['code'],
            properties: {
              code: { type: 'string', enum: ['SETTLED'] },
            },
          },
        },
        execute() {
          throw new Error('network reset');
        },
        probeOperation() {
          return { status: 'CONFIRMED', data: { code: 'SETTLED' } };
        },
      });

      tools.registerTool({
        name: 'ledger.stuck',
        description: 'Always pending upstream operation.',
        effect: 'execute',
        inputSchema: { type: 'object', additionalProperties: false, properties: {} },
        execute() {
          throw new Error('gateway timeout');
        },
        probeOperation() {
          return { status: 'PENDING', reason: 'Upstream clearinghouse offline' };
        },
      });

      // 1. Task calls ledger.post -> fails ambiguously -> completion moves task to `reconciling`
      tasks.registerExecutor(async (runCtx, task) => {
        const opRes = await tools.invoke(runCtx, {
          toolName: 'ledger.post',
          args: { entryId: 'ent-42' },
          opKey: 'op-ent-42',
          goalId: goal.id,
          goalRevision: goal.revision,
        });
        const comp = await tasks.completeTask(runCtx, task.id, {
          output: opRes.status === 'ok' ? 'settled' : 'attempted',
        });
        return comp.task;
      });

      const task = await tasks.createTask(ctx, {
        id: 'task-unknown-1',
        goalId: goal.id,
        prompt: 'Post ledger entry 42',
      });
      const afterFirstRun = await tasks.runTask(ctx, task.id);
      assert.equal(afterFirstRun.status, 'reconciling');
      assert.equal((await operations.getByOpKey(ctx, 'op-ent-42'))?.status, 'UNKNOWN');

      // 2. First sweep sees PENDING -> increments probeAttempts & backs off
      const sweep1 = await operations.sweepUnknown!(ctx);
      assert.equal(sweep1.pending, 1);
      assert.equal((await tasks.getTask(ctx, task.id))?.status, 'reconciling');

      // 3. Remote system settles CONFIRMED -> advance past backoff -> sweep settles record & automatically wakes task back to `queued`!
      remoteLedger.set('op-ent-42', 'CONFIRMED');
      h.clock.advance(2_000);
      const sweep2 = await operations.sweepUnknown!(ctx);
      assert.equal(sweep2.confirmed, 1);
      await h.kernel.drainEvents('tenant-1');

      const op42 = await operations.getByOpKey(ctx, 'op-ent-42');
      assert.equal(op42?.status, 'CONFIRMED');
      assert.equal(op42?.reconciledSource, 'probe');
      // Default probe result is marked untrusted: true!
      assert.equal(op42?.result?.untrusted, true);

      const wokenTask = await tasks.getTask(ctx, task.id);
      assert.equal(wokenTask?.status, 'queued');
      const finishedTask = await tasks.runTask(ctx, task.id);
      assert.equal(finishedTask.status, 'completed');

      // 4. Allowlisted `probeDeclassifies` clears `untrusted` when schema passes
      await tools.invoke(ctx, {
        toolName: 'ledger.post_declassified',
        args: { entryId: 'ent-clean' },
        opKey: 'op-clean-1',
        goalId: goal.id,
        goalRevision: goal.revision,
      });
      const sweepClean = await operations.sweepUnknown!(ctx);
      assert.equal(sweepClean.confirmed, 1);
      const cleanOp = await operations.getByOpKey(ctx, 'op-clean-1');
      assert.equal(cleanOp?.status, 'CONFIRMED');
      assert.equal(cleanOp?.result?.untrusted, false);

      // 5. REJECTED probe settles as REJECTED
      remoteLedger.set('op-rej-1', 'REJECTED');
      await tools.invoke(ctx, {
        toolName: 'ledger.post',
        args: { entryId: 'ent-rej' },
        opKey: 'op-rej-1',
        goalId: goal.id,
        goalRevision: goal.revision,
      });
      const sweepRej = await operations.sweepUnknown!(ctx);
      assert.equal(sweepRej.rejected, 1);
      assert.equal((await operations.getByOpKey(ctx, 'op-rej-1'))?.status, 'REJECTED');

      // 6. Exhausted `maxProbeAttempts` (3) emits `reconciliation_needed` escalation notice via notifier@1!
      await tools.invoke(ctx, {
        toolName: 'ledger.stuck',
        args: {},
        opKey: 'op-stuck-1',
        goalId: goal.id,
        goalRevision: goal.revision,
      });
      for (let attempt = 1; attempt <= 3; attempt++) {
        const res = await operations.sweepUnknown!(ctx);
        assert.equal(res.pending, 1);
        if (attempt < 3) {
          assert.equal(res.escalated, 0);
          h.clock.advance(10_000);
        } else {
          assert.equal(res.escalated, 1);
        }
      }
      const notices = await notifier.listNotices({ tenantId: 'tenant-1', kind: 'reconciliation_needed' });
      assert.equal(notices.length, 1);
      assert.equal(notices[0]!.ref, 'op-stuck-1');
    } finally {
      await h.stop();
    }
  });
});
