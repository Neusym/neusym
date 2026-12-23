/**
 * Regression proofs for how approvals and their single-use grants are bound to the exact call they
 * authorize (2026-11-23 review, Lane E): the real arguments (#64), the task (#58) and the goal
 * revision (#61). They need the real approvals, action-gate, goals and secrets kits together,
 * because the approval issues the grant that action-gate later checks.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { APPROVALS_PORT, type ApprovalsPort } from '@neusym/contract-approvals';
import { GOALS_PORT, type GoalsPort } from '@neusym/contract-goals';
import { PLATFORM_LEVEL_RULES } from '@neusym/contract-levels';
import { SECRETS_PORT, type SecretsPort } from '@neusym/contract-secrets';
import { TOOLS_PORT, type ToolInvocationResult, type ToolsPort } from '@neusym/contract-tools';
import memoryBlobsDriver from '@neusym/driver-blobs-memory';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import cliNotifierDriver from '@neusym/driver-notifier-cli';
import scriptedModelDriver from '@neusym/driver-model-scripted';
import memoryStoreDriver from '@neusym/driver-store-memory';
import memoryTelemetryDriver from '@neusym/driver-telemetry-memory';
import envVaultDriver from '@neusym/driver-vault-env';
import actionGateKit from '@neusym/kit-action-gate';
import approvalsKit from '@neusym/kit-approvals';
import artifactsKit from '@neusym/kit-artifacts';
import auditLedgerKit from '@neusym/kit-audit-ledger';
import completionGateKit from '@neusym/kit-completion-gate';
import diagnosticsKit from '@neusym/kit-diagnostics';
import goalsKit from '@neusym/kit-goals';
import operationJournalKit from '@neusym/kit-operation-journal';
import validatorsKit from '@neusym/kit-validators';
import rulesKit from '@neusym/kit-rules';
import type { DriverDefinition, KitDefinition } from '@neusym/sdk';
import { createBaseplateHarness } from '@neusym/testkit';
import { createReviewKits } from './review-acceptance.test.js';

const SECRET = 'payout-token-4f9c2e';

async function bootCommit(
  opts: { kits?: readonly KitDefinition[]; kitConfigs?: Readonly<Record<string, Record<string, unknown>>> } = {}
) {
  const h = await createBaseplateHarness({
    level: 'commit',
    kits: [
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
      ...(opts.kits ?? []),
    ],
    ...(opts.kitConfigs ? { kitConfigs: opts.kitConfigs } : {}),
    driverDefinitions: new Map<string, DriverDefinition>([
      ['store', memoryStoreDriver],
      ['bus', inprocBusDriver],
      ['vault', envVaultDriver],
      ['blobs', memoryBlobsDriver],
      ['model', scriptedModelDriver],
      ['telemetry', memoryTelemetryDriver],
      ['notifier', cliNotifierDriver],
    ]),
    levelRules: PLATFORM_LEVEL_RULES,
    grants: { systemStore: ['tenancy'] },
    runtimeOverrides: { model: { turns: [] }, vault: { env: { PAYOUT_TOKEN: SECRET } } },
  });
  const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
  const sent: Record<string, unknown>[] = [];
  tools.registerTool({
    name: 'payout.send',
    description: 'Send a payout.',
    effect: 'commit',
    inputSchema: {
      type: 'object',
      required: ['amount'],
      additionalProperties: false,
      properties: { amount: { type: 'number' }, token: { type: 'string' } },
    },
    execute(args) {
      sent.push(args);
      return { untrusted: false, data: { sent: true } };
    },
  });
  return {
    h,
    tools,
    sent,
    approvals: h.kernel.requirePort<ApprovalsPort>(APPROVALS_PORT),
    goals: h.kernel.requirePort<GoalsPort>(GOALS_PORT),
    secrets: h.kernel.requirePort<SecretsPort>(SECRETS_PORT),
    agent: (taskId?: string) =>
      h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1', ...(taskId !== undefined ? { taskId } : {}) }),
    approver: h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'human-cfo' }),
  };
}

const approvalIdOf = (res: ToolInvocationResult): string => {
  assert.equal(res.status, 'require_approval', `expected require_approval, got ${res.status} (${res.code})`);
  assert.ok(res.wait?.ref, 'no approval request was opened');
  return res.wait.ref;
};

describe('Review 2026-11-23 · approval and grant binding (Lane E)', () => {
  it('review #64: a commit whose arguments hold a leased secret can use the approval it was given', async () => {
    const { h, tools, sent, approvals, secrets, agent, approver } = await bootCommit();
    try {
      const ctx = agent();
      await secrets.registerRef(ctx, { id: 'ref-payout', target: 'payout-api', vaultKey: 'PAYOUT_TOKEN' });
      await secrets.leaseForTarget(ctx, 'payout-api');
      const call = { toolName: 'payout.send', args: { amount: 250, token: SECRET } };

      const approvalId = approvalIdOf(await tools.invoke(ctx, call));
      // The person deciding sees the redacted call, never the secret.
      const request = await approvals.getApproval(approver, approvalId);
      assert.ok(request && !JSON.stringify(request.args).includes(SECRET), 'approval shows the secret');
      await approvals.decideApproval(approver, approvalId, { decision: 'approved' });

      const done = await tools.invoke(ctx, call);
      assert.equal(done.status, 'ok', `approved call did not run: ${done.status} ${done.code}`);
      assert.equal(sent.length, 1);

      // A different secret value is a different call: the spent approval does not cover it.
      const other = await tools.invoke(ctx, { toolName: 'payout.send', args: { amount: 250, token: 'other-token' } });
      assert.equal(other.status, 'require_approval');
    } finally {
      await h.stop();
    }
  });

  it("review #58: one task cannot spend an approval or grant issued for another task's call", async () => {
    const { h, tools, sent, approvals, agent, approver } = await bootCommit();
    try {
      const call = { toolName: 'payout.send', args: { amount: 90 } };
      const approvalId = approvalIdOf(await tools.invoke(agent('task-1'), call));
      await approvals.decideApproval(approver, approvalId, { decision: 'approved' });

      // Same actor, same call, another task: it needs its own approval.
      const intruder = await tools.invoke(agent('task-2'), call);
      assert.equal(intruder.status, 'require_approval');
      assert.notEqual(intruder.wait?.ref, approvalId);
      assert.equal(sent.length, 0);

      // The task it was approved for still runs it.
      assert.equal((await tools.invoke(agent('task-1'), call)).status, 'ok');
      assert.equal(sent.length, 1);
    } finally {
      await h.stop();
    }
  });

  it('review #61: after a goal revision, a call under the new revision asks for approval again instead of being denied', async () => {
    const { h, tools, sent, approvals, goals, agent, approver } = await bootCommit();
    try {
      const ctx = agent();
      const goal = await goals.createGoal(ctx, { title: 'Pay vendor', scope: { maxUsd: 1000 } });
      const call = { toolName: 'payout.send', args: { amount: 300 }, goalId: goal.id };

      // An approval decided under revision 1 (its grant is revoked by the revision) ...
      const first = approvalIdOf(await tools.invoke(ctx, call));
      await approvals.decideApproval(approver, first, { decision: 'approved' });
      // ... and one still pending (it goes stale).
      const pending = approvalIdOf(
        await tools.invoke(ctx, { ...call, args: { amount: 301 } })
      );
      await goals.reviseGoal(approver, goal.id, { scope: { maxUsd: 500 } });
      await h.kernel.drainEvents('tenant-a');
      assert.equal((await approvals.getApproval(approver, pending))?.status, 'stale');

      for (const amount of [300, 301]) {
        for (const goalRevision of [undefined, 2]) {
          const res = await tools.invoke(ctx, {
            ...call,
            args: { amount },
            ...(goalRevision !== undefined ? { goalRevision } : {}),
          });
          assert.equal(res.status, 'require_approval', `amount ${amount}, revision ${goalRevision}: ${res.status} ${res.code}`);
        }
      }
      // A call that still names the old revision is refused: the agent is working off a stale goal.
      const stale = await tools.invoke(ctx, { ...call, goalRevision: 1 });
      assert.equal(stale.status, 'denied');
      assert.equal(sent.length, 0);
    } finally {
      await h.stop();
    }
  });

  it('review #60: a rules-kit require_approval is satisfied once a person approves the call', async () => {
    const { h, tools, sent, approvals, agent, approver } = await bootCommit({
      kits: [rulesKit],
      kitConfigs: {
        rules: {
          tables: [
            {
              id: 'payouts',
              domain: 'finance',
              rules: [
                {
                  id: 'large-payout',
                  point: 'action.authorize',
                  decision: 'require_approval',
                  code: 'LARGE_PAYOUT',
                  reason: 'Payouts over 100 need a person.',
                  when: { toolName: 'payout.send', argGt: { amount: 100 } },
                },
              ],
            },
          ],
        },
      },
    });
    try {
      const ctx = agent('task-1');
      const call = { toolName: 'payout.send', args: { amount: 500 }, callId: 'c1' };
      const approvalId = approvalIdOf(await tools.invoke(ctx, call));
      await approvals.decideApproval(approver, approvalId, { decision: 'approved' });

      const done = await tools.invoke(ctx, call);
      assert.equal(done.status, 'ok', `approved call did not run: ${done.status} ${done.code}`);
      assert.equal(sent.length, 1);
      // The same call made again is the same operation: answered from the journal, not sent again.
      const repeat = await tools.invoke(ctx, call);
      assert.deepEqual([repeat.status, repeat.idempotentReplay], ['ok', true]);
      assert.equal(sent.length, 1);
      // The approval was single-use: the next large payout (another call) asks again.
      const again = await tools.invoke(ctx, { ...call, callId: 'c2' });
      assert.equal(again.status, 'require_approval');
      assert.notEqual(again.wait?.ref, approvalId);
      assert.equal(
        (await approvals.listApprovals(approver, { taskId: 'task-1' })).filter((a) => a.status === 'pending').length,
        1
      );
    } finally {
      await h.stop();
    }
  });

  it('the result of a held call says a person approved it; a call that needed no approval says nothing', async () => {
    const { h, tools, sent, approvals, agent, approver } = await bootCommit();
    try {
      const ctx = agent('task-1');
      const call = { toolName: 'payout.send', args: { amount: 40 } };
      const approvalId = approvalIdOf(await tools.invoke(ctx, call));
      await approvals.decideApproval(approver, approvalId, { decision: 'approved' });

      const done = await tools.invoke(ctx, call);
      assert.deepEqual([done.status, done.data], ['ok', { sent: true }]);
      assert.equal(done.reason, `A person approved this call before it ran (approval "${approvalId}").`);
      // It is why the call ran, not a refusal: the result carries no code, and names no approver.
      assert.equal(done.code, undefined);
      assert.ok(!JSON.stringify(done).includes('human-cfo'), 'the result names the approver');
      assert.equal(sent.length, 1);

      tools.registerTool({
        name: 'payout.list',
        description: 'List payouts.',
        effect: 'read',
        inputSchema: { type: 'object', additionalProperties: false, properties: {} },
        execute: () => ({ untrusted: false, data: { count: sent.length } }),
      });
      const listed = await tools.invoke(ctx, { toolName: 'payout.list', args: {} });
      assert.deepEqual([listed.status, listed.reason], ['ok', undefined]);
    } finally {
      await h.stop();
    }
  });
});
