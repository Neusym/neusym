import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { GRANTS_PORT, type GrantsPort } from '@neusym/contract-grants';
import { PLATFORM_LEVEL_RULES } from '@neusym/contract-levels';
import { OPERATIONS_PORT, type OperationsPort } from '@neusym/contract-operations';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { EVENT_ACTION_COMPLETED, TOOLS_PORT, type ActionCompletedPayload, type ToolsPort } from '@neusym/contract-tools';
import memoryBlobsDriver from '@neusym/driver-blobs-memory';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import scriptedModelDriver, { type ScriptedTurn } from '@neusym/driver-model-scripted';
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
import { createBaseplateHarness } from '@neusym/testkit';

/**
 * Operation keys end to end (workstream W2): a model's writes go through the gateway, which keys
 * each call before any guard runs, the journal records them under that key, and a repeat of an
 * operation that already happened is answered from the journal.
 */
async function bootExecuteWorkspace(turns: readonly ScriptedTurn[]) {
  return createBaseplateHarness({
    level: 'execute',
    driverDefinitions: new Map<string, DriverDefinition>([
      ['store', memoryStoreDriver],
      ['bus', inprocBusDriver],
      ['vault', envVaultDriver],
      ['blobs', memoryBlobsDriver],
      ['notifier', cliNotifierDriver],
      ['model', scriptedModelDriver],
      ['telemetry', memoryTelemetryDriver],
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
    runtimeOverrides: { model: { turns }, vault: { env: {} } },
    kitConfigs: { 'completion-gate': { requireEvidenceArtifacts: false } },
  });
}

describe('Operation idempotency acceptance (W2)', () => {
  it('keys each model write by its call, and pays one invoice once however often it is asked', async () => {
    const h = await bootExecuteWorkspace([
      {
        toolCalls: [
          // Two identical notes in one turn are two operations: each call has its own key.
          { id: 'c-note-1', toolName: 'crm.note', args: { text: 'called the customer' } },
          { id: 'c-note-2', toolName: 'crm.note', args: { text: 'called the customer' } },
          // Paying the same invoice twice is one business operation.
          { id: 'c-pay-1', toolName: 'bank.pay', args: { invoiceId: 'INV-7', memo: 'first' } },
          { id: 'c-pay-2', toolName: 'bank.pay', args: { invoiceId: 'INV-7', memo: 'first' } },
        ],
      },
      { text: 'Done.' },
    ]);
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'agent-1' });
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const operations = h.kernel.requirePort<OperationsPort>(OPERATIONS_PORT);
      // A grant for two payments: the repeat must not need (or spend) the second.
      await h.kernel.requirePort<GrantsPort>(GRANTS_PORT).issueGrant(ctx, { tools: ['crm.note', 'bank.pay'], effects: ['execute'] });
      let notes = 0;
      let payments = 0;
      tools.registerTool({
        name: 'crm.note',
        description: 'Adds a note',
        effect: 'execute',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
        execute: () => {
          notes++;
          return { data: { noteId: `n-${notes}` }, untrusted: false };
        },
      });
      tools.registerTool({
        name: 'bank.pay',
        description: 'Pays an invoice',
        effect: 'execute',
        inputSchema: { type: 'object', required: ['invoiceId'], properties: { invoiceId: { type: 'string' }, memo: { type: 'string' } } },
        opKeyFields: ['invoiceId'],
        opKeyPrefix: 'pay',
        execute: () => {
          payments++;
          return { data: { paymentId: `p-${payments}` }, untrusted: false };
        },
      });

      const task = await tasks.createTask(ctx, { prompt: 'Log the call and pay INV-7.' });
      const done = await tasks.runTask(ctx, task.id);
      assert.equal(done.status, 'completed', `${done.haltCode}: ${done.haltReason}`);
      assert.equal(notes, 2, 'two calls, two notes');
      assert.equal(payments, 1, 'one invoice, one payment');

      const ops = await operations.listOperations(ctx, { taskId: task.id });
      assert.equal(ops.length, 3);
      assert.ok(ops.every((o) => o.status === 'CONFIRMED'));
      assert.equal(ops.filter((o) => o.opKey.startsWith('auto:')).length, 2);
      assert.equal(ops.filter((o) => o.opKey.startsWith('pay:')).length, 1);

      const completed = (await h.kernel.readEvents('t1', { types: [EVENT_ACTION_COMPLETED] })).map(
        (e) => e.payload as ActionCompletedPayload
      );
      const pays = completed.filter((p) => p.toolName === 'bank.pay');
      assert.deepEqual(
        pays.map((p) => [p.callId, p.status, p.idempotentReplay === true]),
        [
          ['c-pay-1', 'ok', false],
          ['c-pay-2', 'ok', true],
        ]
      );

      // Another task paying the same invoice gets the recorded payment, not a second one.
      const again = await tools.invoke(h.kernel.createContext({ tenantId: 't1', actorId: 'agent-2', taskId: 'other-task' }), {
        toolName: 'bank.pay',
        args: { invoiceId: 'INV-7', memo: 'first' },
        callId: 'c-x',
      });
      assert.deepEqual([again.status, again.idempotentReplay, again.data?.paymentId], ['ok', true, 'p-1']);
      assert.equal(payments, 1);
    } finally {
      await h.stop();
    }
  });
});
