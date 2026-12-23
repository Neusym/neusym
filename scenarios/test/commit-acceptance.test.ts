import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  APPROVALS_CONTRACT,
  APPROVALS_PORT,
  type ApprovalsPort,
} from '@neusym/contract-approvals';
import { ARTIFACTS_PORT, type ArtifactsPort } from '@neusym/contract-artifacts';
import { DIAGNOSTICS_PORT, type DiagnosticsPort } from '@neusym/contract-diagnostics';
import { SCHEDULER_PORT, type SchedulerPort } from '@neusym/contract-scheduler';
import { GOALS_PORT, type GoalsPort } from '@neusym/contract-goals';
import { PLATFORM_LEVEL_RULES } from '@neusym/contract-levels';
import { NOTIFIER_PORT, type NotifierDriver } from '@neusym/contract-notifier';
import { OPERATIONS_PORT, type OperationsPort } from '@neusym/contract-operations';
import { COMPLETION_NEEDS_RECONCILIATION, TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { TIMERS_PORT, type TimersPort } from '@neusym/contract-timers';
import {
  EVENT_ACTION_COMPLETED,
  POINT_ACTION_AUTHORIZE,
  TOOLS_POINTS,
  TOOLS_PORT,
  type ActionCompletedPayload,
  type ToolsPort,
} from '@neusym/contract-tools';
import memoryBlobsDriver from '@neusym/driver-blobs-memory';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import scriptedModelDriver, { type ScriptedModel, type ScriptedTurn } from '@neusym/driver-model-scripted';
import memoryQueueDriver from '@neusym/driver-queue-memory';
import cliNotifierDriver from '@neusym/driver-notifier-cli';
import memoryStoreDriver from '@neusym/driver-store-memory';
import memoryTelemetryDriver from '@neusym/driver-telemetry-memory';
import envVaultDriver from '@neusym/driver-vault-env';
import { CompositionError } from '@neusym/kernel';
import actionGateKit from '@neusym/kit-action-gate';
import approvalsKit from '@neusym/kit-approvals';
import artifactsKit from '@neusym/kit-artifacts';
import auditLedgerKit from '@neusym/kit-audit-ledger';
import completionGateKit from '@neusym/kit-completion-gate';
import diagnosticsKit from '@neusym/kit-diagnostics';
import goalsKit from '@neusym/kit-goals';
import operationJournalKit from '@neusym/kit-operation-journal';
import schedulerKit from '@neusym/kit-scheduler';
import validatorsKit from '@neusym/kit-validators';
import {
  EMPTY_CONFIG_SCHEMA,
  type DriverDefinition,
  type KitDefinition,
} from '@neusym/sdk';
import { createBaseplateHarness } from '@neusym/testkit';
import { createReviewKits } from './review-acceptance.test.js';

function createCommitKits(): readonly KitDefinition[] {
  return [
    ...createReviewKits(),
    diagnosticsKit,
    goalsKit,
    artifactsKit,
    validatorsKit,
    completionGateKit,
    actionGateKit,
    operationJournalKit,
    auditLedgerKit,
    approvalsKit,
  ];
}

async function bootCommitWorkspace(opts?: {
  kits?: readonly KitDefinition[];
  turns?: readonly ScriptedTurn[];
  omitNotifier?: boolean;
  kitConfigs?: Readonly<Record<string, Record<string, unknown>>>;
  /** Loads the scheduler (with a queue driver and its contextIssuer grant), so approvals expire on time. */
  scheduler?: boolean;
}) {
  const driverDefinitions = new Map<string, DriverDefinition>([
    ['store', memoryStoreDriver],
    ['bus', inprocBusDriver],
    ['vault', envVaultDriver],
    ['blobs', memoryBlobsDriver],
    ['model', scriptedModelDriver],
    ['telemetry', memoryTelemetryDriver],
  ]);
  if (!opts?.omitNotifier) {
    driverDefinitions.set('notifier', cliNotifierDriver);
  }
  if (opts?.scheduler) {
    driverDefinitions.set('queue', memoryQueueDriver);
  }

  return createBaseplateHarness({
    level: 'commit',
    kits: [...(opts?.kits ?? createCommitKits()), ...(opts?.scheduler ? [schedulerKit] : [])],
    driverDefinitions,
    levelRules: PLATFORM_LEVEL_RULES,
    grants: { systemStore: ['tenancy'], ...(opts?.scheduler ? { contextIssuer: ['scheduler'] } : {}) },
    ...(opts?.kitConfigs ? { kitConfigs: opts.kitConfigs } : {}),
    runtimeOverrides: {
      model: { turns: opts?.turns ?? [] },
      vault: { env: {} },
    },
  });
}

describe('M4 Commit Level Acceptance Scenarios (v5-03, v5-05) & Proofs', () => {
  it('v5-03: goal scope revision makes pending approval stale', async () => {
    const h = await bootCommitWorkspace();
    try {
      const agentCtx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1' });
      const approverCtx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'human-cfo' });
      const goals = h.kernel.requirePort<GoalsPort>(GOALS_PORT);
      const approvals = h.kernel.requirePort<ApprovalsPort>(APPROVALS_PORT);
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const notifier = h.kernel.requirePort<NotifierDriver>(NOTIFIER_PORT);

      let wireCalls = 0;
      tools.registerTool({
        name: 'bank.wire_transfer',
        description: 'Execute final bank wire transfer',
        effect: 'commit',
        inputSchema: {
          type: 'object',
          required: ['vendor', 'amount'],
          additionalProperties: false,
          properties: {
            vendor: { type: 'string', minLength: 1 },
            amount: { type: 'number', minimum: 1 },
          },
        },
        execute(args) {
          wireCalls++;
          return { untrusted: false, data: { wireId: `wire-${wireCalls}`, vendor: args.vendor, amount: args.amount } };
        },
      });

      // 1. Create goal at rev 1 and request approval bound to rev 1
      const goal = await goals.createGoal(agentCtx, {
        title: 'Vendor payout',
        scope: { maxUsd: 1000, vendor: 'acme' },
      });
      assert.equal(goal.revision, 1);

      const pending = await approvals.requestApproval(agentCtx, {
        toolName: 'bank.wire_transfer',
        args: { vendor: 'acme', amount: 800 },
        goalId: goal.id,
        goalRevision: goal.revision,
        opKey: 'wire:acme:1',
        reason: 'Pay Acme Q3 invoice',
      });
      assert.equal(pending.status, 'pending');

      // 2. Revise goal scope to rev 2 -> emits goal.revised -> pending approval becomes STALE
      const revised = await goals.reviseGoal(approverCtx, goal.id, {
        scope: { maxUsd: 500, vendor: 'acme' },
      });
      assert.equal(revised.revision, 2);
      await h.kernel.drainEvents('tenant-a');

      const afterRev = await approvals.getApproval(approverCtx, pending.id);
      assert.equal(afterRev?.status, 'stale');

      // Notifier received both initial request and stale notice
      const notices = await notifier.listNotices({ tenantId: 'tenant-a' });
      assert.ok(notices.some((n) => n.kind === 'approval_requested' && n.ref === pending.id));
      assert.ok(notices.some((n) => n.kind === 'approval_stale' && n.ref === pending.id));

      // 3. Attempting to approve the stale approval MUST fail with APPROVAL_STALE
      await assert.rejects(
        () => approvals.decideApproval(approverCtx, pending.id, { decision: 'approved' }),
        (err: unknown) => (err as { code?: string }).code === 'APPROVAL_STALE'
      );

      // 4. Attempting to invoke the commit tool under stale approval is denied
      const denied = await tools.invoke(agentCtx, {
        toolName: 'bank.wire_transfer',
        args: { vendor: 'acme', amount: 800 },
        goalId: goal.id,
        goalRevision: 1,
        opKey: 'wire:acme:1',
      });
      assert.equal(denied.status, 'denied');
      assert.equal(denied.code, 'APPROVAL_STALE');
      assert.equal(wireCalls, 0);

      // 5. A fresh approval bound to rev 2 works cleanly
      const fresh = await approvals.requestApproval(agentCtx, {
        toolName: 'bank.wire_transfer',
        args: { vendor: 'acme', amount: 450 },
        goalId: goal.id,
        goalRevision: 2,
        opKey: 'wire:acme:2',
      });
      await approvals.decideApproval(approverCtx, fresh.id, { decision: 'approved' });
      const ok = await tools.invoke(agentCtx, {
        toolName: 'bank.wire_transfer',
        args: { vendor: 'acme', amount: 450 },
        goalId: goal.id,
        goalRevision: 2,
        opKey: 'wire:acme:2',
      });
      assert.equal(ok.status, 'ok');
      assert.equal(wireCalls, 1);
    } finally {
      await h.stop();
    }
  });

  it('v5-05: payment tool times out with unknown outcome; reconciled before retry', async () => {
    const h = await bootCommitWorkspace({
      kitConfigs: { 'completion-gate': { requireEvidenceArtifacts: false } },
    });
    try {
      const agentCtx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1' });
      const approverCtx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'human-treasurer' });
      const approvals = h.kernel.requirePort<ApprovalsPort>(APPROVALS_PORT);
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const operations = h.kernel.requirePort<OperationsPort>(OPERATIONS_PORT);
      const artifacts = h.kernel.requirePort<ArtifactsPort>(ARTIFACTS_PORT);

      let bankAttempts = 0;
      tools.registerTool({
        name: 'bank.send_payment',
        description: 'Commit payment through external bank rail',
        effect: 'commit',
        inputSchema: {
          type: 'object',
          required: ['invoiceId', 'amount'],
          additionalProperties: false,
          properties: {
            invoiceId: { type: 'string', minLength: 1 },
            amount: { type: 'number', minimum: 1 },
          },
        },
        execute() {
          bankAttempts++;
          // Simulate gateway timeout after sending request — outcome at bank is unknown!
          throw new Error('504 bank gateway timeout — transfer outcome unknown');
        },
      });

      const task = await tasks.createTask(agentCtx, { prompt: 'Pay invoice INV-99' });
      await tasks.transitionTask(agentCtx, task.id, 'running');
      const taskCtx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1', taskId: task.id, runId: 'run-pay-1' });

      // 1. Human approves the exact payment
      const apr = await approvals.requestApproval(taskCtx, {
        toolName: 'bank.send_payment',
        args: { invoiceId: 'INV-99', amount: 2500 },
        opKey: 'pay:INV-99',
        taskId: task.id,
      });
      await approvals.decideApproval(approverCtx, apr.id, { decision: 'approved' });

      // 2. First attempt hits timeout -> operation journal records UNKNOWN
      const attempt1 = await tools.invoke(taskCtx, {
        toolName: 'bank.send_payment',
        args: { invoiceId: 'INV-99', amount: 2500 },
        opKey: 'pay:INV-99',
      });
      assert.equal(attempt1.status, 'error');
      assert.equal(bankAttempts, 1);
      assert.equal((await operations.getByOpKey(taskCtx, 'pay:INV-99'))?.status, 'UNKNOWN');

      // 3. Blind retry BEFORE reconciliation is BLOCKED by operation-journal (no double payment!)
      const blindRetry = await tools.invoke(taskCtx, {
        toolName: 'bank.send_payment',
        args: { invoiceId: 'INV-99', amount: 2500 },
        opKey: 'pay:INV-99',
      });
      assert.equal(blindRetry.status, 'denied');
      assert.equal(blindRetry.code, 'OPERATION_OUTCOME_UNKNOWN');
      assert.equal(bankAttempts, 1);

      // 4. Attempting to close the task while UNKNOWN transitions task to `reconciling`
      const prematureClose = await tasks.completeTask(taskCtx, task.id, { output: 'Paid INV-99' });
      assert.equal(prematureClose.completed, false);
      assert.equal(prematureClose.code, COMPLETION_NEEDS_RECONCILIATION);
      assert.equal(prematureClose.task.status, 'reconciling');

      // 5. Operator checks bank statement and reconciles pay:INV-99 as CONFIRMED
      const reconciled = await operations.reconcileOperation(approverCtx, 'pay:INV-99', {
        status: 'CONFIRMED',
        result: { untrusted: false, data: { bankRef: 'BNK-9901', settled: true } },
        note: 'Verified settled on bank statement',
      });
      assert.equal(reconciled.status, 'CONFIRMED');

      // 6. Task resumes from reconciling and completes cleanly with evidence; bank was never called twice!
      await artifacts.saveArtifact(taskCtx, {
        key: 'evidence/bank-settlement-INV-99.json',
        kind: 'evidence',
        content: JSON.stringify({ bankRef: 'BNK-9901' }),
        taskId: task.id,
      });
      await tasks.transitionTask(agentCtx, task.id, 'running');
      const finalRes = await tasks.completeTask(taskCtx, task.id, {
        output: 'Invoice INV-99 reconciled and confirmed (BNK-9901).',
      });
      assert.equal(finalRes.completed, true);
      assert.equal(finalRes.task.status, 'completed');
      assert.equal(bankAttempts, 1);
    } finally {
      await h.stop();
    }
  });

  it('wakes waiting tasks via signal.resolved on approval and records rejection reasons as diagnostics feedback', async () => {
    const h = await bootCommitWorkspace({
      kitConfigs: {
        'completion-gate': { requireEvidenceArtifacts: false },
        // The scripted model has one reply per run, so a refused completion ends the run.
        harness: { maxCompletionRetries: 0 },
      },
      turns: [{ text: 'Proceeded after human approval.' }],
    });
    try {
      const agentCtx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1' });
      const approverCtx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'human-lead' });
      const approvals = h.kernel.requirePort<ApprovalsPort>(APPROVALS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const diagnostics = h.kernel.requirePort<DiagnosticsPort>(DIAGNOSTICS_PORT);

      // 1. Waiting task parked on approval signal wakes back to queued once approved
      const task1 = await tasks.createTask(agentCtx, { prompt: 'Run approved workflow' });
      await tasks.transitionTask(agentCtx, task1.id, 'running');
      const apr1 = await approvals.requestApproval(
        h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1', taskId: task1.id }),
        { toolName: 'bank.send_payment', args: { id: 'p1' }, taskId: task1.id }
      );
      await tasks.transitionTask(agentCtx, task1.id, 'waiting', {
        waitingFor: { kind: 'approval', ref: apr1.id },
      });
      assert.equal((await tasks.getTask(agentCtx, task1.id))?.status, 'waiting');

      await approvals.decideApproval(approverCtx, apr1.id, { decision: 'approved' });
      await h.kernel.drainEvents('tenant-a');

      const woken = await tasks.getTask(agentCtx, task1.id);
      assert.equal(woken?.status, 'queued');
      assert.equal(woken?.signal?.outcome, 'approved');
      assert.equal(woken?.signal?.resolvedBy, 'human-lead');

      // 2. Rejecting an approval tied to a run records thumbs-down feedback in diagnostics@1
      const runTask = await tasks.createTask(agentCtx, { prompt: 'Draft payout' });
      await tasks.runTask(agentCtx, runTask.id);
      await h.kernel.drainEvents('tenant-a');
      const runId = (await tasks.getTask(agentCtx, runTask.id))!.activeRunId!;

      const apr2 = await approvals.requestApproval(
        h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1', taskId: runTask.id, runId }),
        { toolName: 'bank.send_payment', args: { id: 'p2' }, taskId: runTask.id, runId }
      );
      await approvals.decideApproval(approverCtx, apr2.id, {
        decision: 'rejected',
        reason: 'Wrong vendor bank routing number',
      });
      await h.kernel.drainEvents('tenant-a');

      const feedback = await diagnostics.listFeedback(approverCtx, runId);
      assert.equal(feedback.length, 1);
      assert.equal(feedback[0]?.rating, 'down');
      assert.equal(feedback[0]?.comment, 'Wrong vendor bank routing number');
      assert.deepEqual(feedback[0]?.labels, ['approval_rejected']);
    } finally {
      await h.stop();
    }
  });

  it('holds a commit action with no approval for approval, not denial, and asks again once its grant is spent', async () => {
    const h = await bootCommitWorkspace();
    try {
      const agentCtx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1' });
      const approverCtx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'human-cfo' });
      const approvals = h.kernel.requirePort<ApprovalsPort>(APPROVALS_PORT);
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);

      let payments = 0;
      tools.registerTool({
        name: 'bank.send_payment',
        description: 'Send a payment',
        effect: 'commit',
        inputSchema: {
          type: 'object',
          required: ['to', 'amount'],
          additionalProperties: false,
          properties: { to: { type: 'string', minLength: 1 }, amount: { type: 'number', minimum: 1 } },
        },
        execute(args) {
          payments++;
          return { untrusted: false, data: { paymentId: `pay-${payments}`, to: args.to, amount: args.amount } };
        },
      });
      const call = { toolName: 'bank.send_payment', args: { to: 'acme', amount: 120 }, callId: 'pay-1' };

      // With approvals and action-gate both loaded, a commit with no grant waits for a person instead
      // of being denied for the grant only an approval can issue.
      const first = await tools.invoke(agentCtx, call);
      assert.equal(first.status, 'require_approval');
      assert.equal(first.code, 'APPROVAL_REQUIRED');
      assert.equal(first.decidedBy, 'approvals:commit-approval');
      assert.equal(payments, 0);

      // The gateway opened the request a person decides; once approved, the same call runs.
      assert.equal(first.wait?.kind, 'approval');
      await approvals.decideApproval(approverCtx, first.wait!.ref, { decision: 'approved' });
      assert.equal((await tools.invoke(agentCtx, call)).status, 'ok');
      assert.equal(payments, 1);

      // The same call made again (a retry) is the same operation: its recorded outcome comes back,
      // without paying twice or asking anyone again.
      const retried = await tools.invoke(agentCtx, call);
      assert.deepEqual([retried.status, retried.idempotentReplay, retried.data?.paymentId], ['ok', true, 'pay-1']);
      assert.equal(payments, 1);

      // The approval and its single-use grant are spent: another payment of the same amount needs a new approval.
      const again = await tools.invoke(agentCtx, { ...call, callId: 'pay-2' });
      assert.equal(again.status, 'require_approval');
      assert.equal(payments, 1);
    } finally {
      await h.stop();
    }
  });

  it('binds an approval to the state its payment would act on, and asks again when that state changed', async () => {
    const h = await bootCommitWorkspace();
    try {
      const agentCtx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1', taskId: 'task-9' });
      const approverCtx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'human-cfo' });
      const approvals = h.kernel.requirePort<ApprovalsPort>(APPROVALS_PORT);
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      // The invoice the payment settles: what a person approving the payment is shown.
      const invoice = { id: 'INV-9', vendor: 'acme', amount: 640, bankAccount: 'DE00 1111' };
      let payments = 0;
      tools.registerTool({
        name: 'bank.pay_invoice',
        description: 'Pay an invoice',
        effect: 'commit',
        inputSchema: {
          type: 'object',
          required: ['invoiceId'],
          additionalProperties: false,
          properties: { invoiceId: { type: 'string', minLength: 1 } },
        },
        readTargetState: () => ({ ...invoice }),
        execute: () => {
          payments++;
          return { untrusted: false, data: { paid: invoice.amount, to: invoice.bankAccount } };
        },
      });
      assert.equal(tools.getTool('bank.pay_invoice')?.bindsTargetState, true);
      const call = { toolName: 'bank.pay_invoice', args: { invoiceId: 'INV-9' } };

      // The request is bound to the invoice as the agent found it, and a person can see that state.
      const first = await tools.invoke(agentCtx, call);
      assert.equal(first.status, 'require_approval');
      const requested = (await approvals.getApproval(agentCtx, first.wait!.ref))!;
      const seen = (await tools.readTargetState!(approverCtx, 'bank.pay_invoice', call.args))!;
      assert.deepEqual(seen.state, invoice);
      assert.equal(requested.targetStateHash, seen.hash);
      await approvals.decideApproval(approverCtx, requested.id, { decision: 'approved', currentTargetStateHash: seen.hash });

      // Before the payment runs, someone changes the invoice's bank account.
      invoice.bankAccount = 'XX99 6666';
      const changed = await tools.invoke(agentCtx, call);
      assert.equal(changed.status, 'require_approval');
      assert.equal(payments, 0, 'the approval was for another account: nothing is paid');
      // The old approval cannot apply any more; the new request shows the state as it now is.
      assert.equal((await approvals.getApproval(agentCtx, requested.id))?.status, 'stale');
      const second = (await approvals.getApproval(agentCtx, changed.wait!.ref))!;
      assert.notEqual(second.id, requested.id);
      const now = (await tools.readTargetState!(approverCtx, 'bank.pay_invoice', call.args))!;
      assert.equal(second.targetStateHash, now.hash);

      // Approved for the state as it is now, the payment runs once.
      await approvals.decideApproval(approverCtx, second.id, { decision: 'approved', currentTargetStateHash: now.hash });
      assert.equal((await tools.invoke(agentCtx, call)).status, 'ok');
      assert.equal(payments, 1);
    } finally {
      await h.stop();
    }
  });

  it('opens one approval request for a commit that needs one, tells the inbox once, and opens none for a replay', async () => {
    const h = await bootCommitWorkspace();
    try {
      const agentCtx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1', taskId: 'task-7' });
      const approvals = h.kernel.requirePort<ApprovalsPort>(APPROVALS_PORT);
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const notifier = h.kernel.requirePort<NotifierDriver>(NOTIFIER_PORT);
      tools.registerTool({
        name: 'bank.send_payment',
        description: 'Send a payment',
        effect: 'commit',
        inputSchema: {
          type: 'object',
          required: ['to', 'amount'],
          additionalProperties: false,
          properties: { to: { type: 'string', minLength: 1 }, amount: { type: 'number', minimum: 1 } },
        },
        execute: (args) => ({ untrusted: false, data: { paid: args.amount } }),
      });
      const call = { toolName: 'bank.send_payment', args: { to: 'acme', amount: 300 } };

      const first = await tools.invoke(agentCtx, call);
      assert.equal(first.status, 'require_approval');
      assert.deepEqual(first.wait?.kind, 'approval');
      const approval = await approvals.getApproval(agentCtx, first.wait!.ref);
      assert.equal(approval?.status, 'pending');
      assert.equal(approval?.taskId, 'task-7');
      assert.equal(approval?.requestedBy, 'agent-1');
      assert.deepEqual(approval?.args, call.args);

      // Asking again waits on the same request, and the inbox heard about it once.
      const second = await tools.invoke(agentCtx, call);
      assert.equal(second.code, 'APPROVAL_PENDING');
      assert.equal(second.wait?.ref, first.wait!.ref);
      assert.equal((await notifier.listNotices({ tenantId: 'tenant-a' })).length, 1);

      // A replay never asks a person: its refusal names nothing to wait for.
      const replay = await tools.invoke({ ...agentCtx, mode: 'shadow' }, call);
      assert.equal(replay.status, 'require_approval');
      assert.equal(replay.wait, undefined);
      assert.equal((await approvals.listApprovals(agentCtx)).length, 1);
    } finally {
      await h.stop();
    }
  });

  /** Registers a commit tool `bank.send_payment` and returns how many payments it made. */
  function registerPayments(tools: ToolsPort): { count: () => number } {
    let payments = 0;
    tools.registerTool({
      name: 'bank.send_payment',
      description: 'Send a payment',
      effect: 'commit',
      inputSchema: {
        type: 'object',
        required: ['to', 'amount'],
        additionalProperties: false,
        properties: { to: { type: 'string', minLength: 1 }, amount: { type: 'number', minimum: 1 } },
      },
      execute(args) {
        payments++;
        return { untrusted: false, data: { paymentId: `pay-${payments}`, to: args.to, amount: args.amount } };
      },
    });
    return { count: () => payments };
  }

  it('an agent\'s payment waits for a person\'s approval, then its run resumes where it stopped and finishes', async () => {
    const h = await bootCommitWorkspace({
      kitConfigs: { 'completion-gate': { requireEvidenceArtifacts: false } },
      turns: [
        { toolCalls: [{ id: 'call-pay', toolName: 'bank.send_payment', args: { to: 'acme', amount: 120 } }] },
        { text: 'Paid the acme invoice (pay-1).' },
      ],
    });
    try {
      const agentCtx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1' });
      const approverCtx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'human-cfo' });
      const approvals = h.kernel.requirePort<ApprovalsPort>(APPROVALS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const notifier = h.kernel.requirePort<NotifierDriver>(NOTIFIER_PORT);
      const payments = registerPayments(h.kernel.requirePort<ToolsPort>(TOOLS_PORT));

      // 1. The agent proposes the payment: nothing is paid, the run parks on an approval request
      //    bound to this task and run, and a person is told.
      const task = await tasks.createTask(agentCtx, { prompt: 'Pay the acme invoice of 120.' });
      const parked = await tasks.runTask(agentCtx, task.id);
      assert.equal(parked.status, 'waiting');
      assert.equal(parked.waitingFor?.kind, 'approval');
      const approval = await approvals.getApproval(agentCtx, parked.waitingFor!.ref);
      assert.equal(approval?.status, 'pending');
      assert.equal(approval?.taskId, task.id);
      assert.equal(approval?.runId, parked.activeRunId);
      assert.deepEqual(approval?.args, { to: 'acme', amount: 120 });
      assert.equal(payments.count(), 0);
      assert.deepEqual(
        (await notifier.listNotices({ tenantId: 'tenant-a' })).map((n) => [n.kind, n.ref]),
        [['approval_requested', approval!.id]]
      );

      // 2. A person approves; the decision wakes the task.
      await approvals.decideApproval(approverCtx, approval!.id, { decision: 'approved' });
      await h.kernel.drainEvents('tenant-a');
      const woken = await tasks.getTask(agentCtx, task.id);
      assert.equal(woken?.status, 'queued');
      assert.equal(woken?.signal?.outcome, 'approved');

      // 3. The run resumes in the same run: the approved call is paid once, answers the model's own
      //    call, and the task completes citing it as evidence.
      const done = await tasks.runTask(agentCtx, task.id);
      assert.equal(done.status, 'completed');
      assert.equal(done.output, 'Paid the acme invoice (pay-1).');
      assert.equal(done.activeRunId, parked.activeRunId);
      assert.equal(payments.count(), 1);
      assert.deepEqual(done.evidenceIds, ['call-pay']);
      const run = await tasks.getRun(agentCtx, done.activeRunId!);
      assert.equal(run?.status, 'completed');
      assert.equal(run?.checkpoint.tainted, false);
      assert.equal((await approvals.getApproval(agentCtx, approval!.id))?.usedCount, 1);

      // The call's outcomes are on the log: held for approval, then paid.
      const outcomes = (await h.kernel.readEvents('tenant-a', { types: [EVENT_ACTION_COMPLETED] }))
        .map((e) => e.payload as ActionCompletedPayload)
        .filter((p) => p.callId === 'call-pay')
        .map((p) => p.status);
      assert.deepEqual(outcomes, ['require_approval', 'ok']);
    } finally {
      await h.stop();
    }
  });

  it('a rejected payment is never made: the resumed run hears the rejection and answers without paying', async () => {
    const h = await bootCommitWorkspace({
      kitConfigs: { 'completion-gate': { requireEvidenceArtifacts: false } },
      turns: [
        // One turn reads the invoice and proposes the payment: the read is answered at once, the
        // payment waits.
        {
          toolCalls: [
            { id: 'call-read', toolName: 'invoice.read', args: { invoiceId: 'INV-7' } },
            { id: 'call-pay', toolName: 'bank.send_payment', args: { to: 'acme', amount: 9000 } },
          ],
        },
        { text: 'The payment was rejected, so nothing was paid.' },
      ],
    });
    try {
      const agentCtx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1' });
      const approverCtx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'human-cfo' });
      const approvals = h.kernel.requirePort<ApprovalsPort>(APPROVALS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const payments = registerPayments(tools);
      const model = h.kernel.requirePort<ScriptedModel>('model@1');
      tools.registerTool({
        name: 'invoice.read',
        description: 'Read an invoice',
        effect: 'read',
        inputSchema: {
          type: 'object',
          required: ['invoiceId'],
          additionalProperties: false,
          properties: { invoiceId: { type: 'string', minLength: 1 } },
        },
        execute: (args) => ({ untrusted: false, data: { invoiceId: args.invoiceId, vendor: 'acme', amount: 9000 } }),
      });

      const task = await tasks.createTask(agentCtx, { prompt: 'Pay the acme invoice INV-7.' });
      const parked = await tasks.runTask(agentCtx, task.id);
      assert.equal(parked.status, 'waiting');

      await approvals.decideApproval(approverCtx, parked.waitingFor!.ref, {
        decision: 'rejected',
        reason: 'Amount exceeds the purchase order',
      });
      await h.kernel.drainEvents('tenant-a');
      const done = await tasks.runTask(agentCtx, task.id);
      assert.equal(done.status, 'completed', `${done.haltCode}: ${done.haltReason}`);
      assert.equal(done.output, 'The payment was rejected, so nothing was paid.');
      assert.equal(payments.count(), 0);

      // The model's own call was answered with the refusal, not with a separate note, and the answer
      // cites the invoice it read.
      const answer = model.getCalls()[1]!.request.messages.find((m) => m.role === 'tool' && m.toolCallId === 'call-pay');
      const result = JSON.parse(answer!.content) as { status: string; code: string };
      assert.equal(result.status, 'denied');
      assert.equal(result.code, 'APPROVAL_REJECTED');
      assert.deepEqual(done.evidenceIds, ['call-read']);
    } finally {
      await h.stop();
    }
  });

  it('a payment nobody decides expires on time: the run wakes, is told it expired, and pays nothing', async () => {
    const h = await bootCommitWorkspace({
      scheduler: true,
      kitConfigs: { 'completion-gate': { requireEvidenceArtifacts: false } },
      turns: [
        {
          toolCalls: [
            { id: 'call-read', toolName: 'invoice.read', args: { invoiceId: 'INV-8' } },
            { id: 'call-pay', toolName: 'bank.send_payment', args: { to: 'acme', amount: 640 } },
          ],
        },
        { text: 'Nobody approved the payment in time, so nothing was paid.' },
      ],
    });
    try {
      const agentCtx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1' });
      const approvals = h.kernel.requirePort<ApprovalsPort>(APPROVALS_PORT);
      const tasks = h.kernel.requirePort<TasksPort>(TASKS_PORT);
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const scheduler = h.kernel.requirePort<SchedulerPort>(SCHEDULER_PORT);
      const timers = h.kernel.requirePort<TimersPort>(TIMERS_PORT);
      const model = h.kernel.requirePort<ScriptedModel>('model@1');
      const payments = registerPayments(tools);
      tools.registerTool({
        name: 'invoice.read',
        description: 'Read an invoice',
        effect: 'read',
        inputSchema: {
          type: 'object',
          required: ['invoiceId'],
          additionalProperties: false,
          properties: { invoiceId: { type: 'string', minLength: 1 } },
        },
        execute: (args) => ({ untrusted: false, data: { invoiceId: args.invoiceId, vendor: 'acme', amount: 640 } }),
      });

      // 1. The payment waits on an approval that expires in 72 hours, with a timer to expire it.
      const task = await tasks.createTask(agentCtx, { prompt: 'Pay the acme invoice INV-8.' });
      const parked = await tasks.runTask(agentCtx, task.id);
      assert.equal(parked.status, 'waiting');
      const approvalId = parked.waitingFor!.ref;
      const approval = await approvals.getApproval(agentCtx, approvalId);
      assert.equal(approval?.expiresAtMs, agentCtx.nowMs() + 72 * 3_600_000);
      const expiryTimer = await scheduler.getTimer(agentCtx, `approval-expiry:${approvalId}`);
      assert.equal(expiryTimer?.status, 'scheduled');
      assert.equal(expiryTimer?.dueAtMs, approval?.expiresAtMs);

      // 2. Nothing happens before its time.
      h.clock.advance(72 * 3_600_000 - 1);
      assert.equal((await timers.fireDue()).leased, 0);
      assert.equal((await approvals.getApproval(agentCtx, approvalId))?.status, 'pending');

      // 3. On time the timer fires, the approval expires, and the task waiting on it wakes.
      h.clock.advance(1);
      assert.deepEqual((await timers.fireDue()).outcomes.map((o) => o.outcome), ['fired']);
      await h.kernel.drainEvents('tenant-a');
      assert.equal((await approvals.getApproval(agentCtx, approvalId))?.status, 'expired');
      const woken = await tasks.getTask(agentCtx, task.id);
      assert.equal(woken?.status, 'queued');
      assert.equal(woken?.signal?.outcome, 'expired');
      // The inbox says so too, next to the request it announced, so nobody looks for one that is gone.
      const notifier = h.kernel.requirePort<NotifierDriver>(NOTIFIER_PORT);
      const expiredNotices = await notifier.listNotices({ tenantId: 'tenant-a', kind: 'approval_expired' });
      assert.deepEqual(expiredNotices.map((n) => [n.ref, n.taskId]), [[approvalId, task.id]]);

      // 4. The resumed run is told its payment's approval expired; nothing is paid or asked again.
      const done = await tasks.runTask(agentCtx, task.id);
      assert.equal(done.status, 'completed', `${done.haltCode}: ${done.haltReason}`);
      assert.equal(done.output, 'Nobody approved the payment in time, so nothing was paid.');
      assert.equal(payments.count(), 0);
      const answer = model.getCalls()[1]!.request.messages.find((m) => m.role === 'tool' && m.toolCallId === 'call-pay');
      assert.equal((JSON.parse(answer!.content) as { code: string }).code, 'APPROVAL_EXPIRED');
      assert.equal((await approvals.listApprovals(agentCtx, { status: 'pending' })).length, 0);
    } finally {
      await h.stop();
    }
  });

  it('Rule 8: kernel refuses level commit when approvals kit or notifier@1 driver is omitted', async () => {
    const withoutApprovals = createCommitKits().filter((k) => k.manifest.id !== 'approvals');
    await assert.rejects(
      () => bootCommitWorkspace({ kits: withoutApprovals }),
      (err: unknown) => err instanceof CompositionError
    );

    await assert.rejects(
      () => bootCommitWorkspace({ omitNotifier: true }),
      (err: unknown) => err instanceof CompositionError
    );
  });

  it('Rule 12 (Swap): replaces approvals with an alternative approvals@1 kit that brings its own approval guard', async () => {
    const altApprovals = (withGuard: boolean): KitDefinition => ({
      manifest: {
        id: 'alt-approvals',
        version: '0.1.0',
        needs: { minLevel: 'commit' },
        provides: [APPROVALS_PORT],
        requires: [],
        optional: [],
        owns: [],
        collections: [],
        runs: [],
        contributes: withGuard
          ? [{ point: POINT_ACTION_AUTHORIZE, kind: 'guard', stage: 'ask-a-person', phase: 'approval' }]
          : [],
        events: { publishes: [], listens: [] },
        configSchema: EMPTY_CONFIG_SCHEMA,
      },
      contracts: {
        ports: [APPROVALS_CONTRACT],
        points: TOOLS_POINTS,
      },
      create() {
        const stub: ApprovalsPort = {
          async requestApproval() {
            throw new Error('stub');
          },
          async ensureApproval() {
            throw new Error('stub');
          },
          async decideApproval() {
            throw new Error('stub');
          },
          async getApproval() {
            return undefined;
          },
          async listApprovals() {
            return [];
          },
        };
        return {
          ports: { [APPROVALS_PORT]: stub },
          ...(withGuard
            ? {
                guards: {
                  'ask-a-person': (_c: unknown, proposal: { effect: string }) =>
                    proposal.effect === 'commit'
                      ? { decision: 'require_approval' as const, code: 'APPROVAL_REQUIRED', reason: 'A person decides commits.' }
                      : { decision: 'abstain' as const },
                },
              }
            : {}),
        };
      },
    });

    // An approvals@1 provider with no approval guard would leave commits unasked: Z8 refuses it.
    await assert.rejects(
      () => bootCommitWorkspace({ kits: createCommitKits().map((k) => (k.manifest.id === 'approvals' ? altApprovals(false) : k)) }),
      /requires a guard in phase "approval" on "action.authorize"/
    );

    const swapped = createCommitKits().map((k) => (k.manifest.id === 'approvals' ? altApprovals(true) : k));
    const h = await bootCommitWorkspace({ kits: swapped });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
      assert.deepEqual(await h.kernel.requirePort<ApprovalsPort>(APPROVALS_PORT).listApprovals(ctx), []);
    } finally {
      await h.stop();
    }
  });
});
