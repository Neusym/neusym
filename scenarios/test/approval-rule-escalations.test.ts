import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { APPROVALS_PORT, type ApprovalsPort } from '@neusym/contract-approvals';
import { CODE_UNDO_TIER_NO_UNDO } from '@neusym/contract-reversibility';
import { RULES_PORT, type RulesPort } from '@neusym/contract-rules';
import { POINT_ACTION_AUTHORIZE, TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryStoreDriver from '@neusym/driver-store-memory';
import actionGateKit from '@neusym/kit-action-gate';
import approvalsKit from '@neusym/kit-approvals';
import artifactsKit from '@neusym/kit-artifacts';
import budgetKit from '@neusym/kit-budget';
import completionGateKit from '@neusym/kit-completion-gate';
import goalsKit from '@neusym/kit-goals';
import reversibilityGateKit from '@neusym/kit-reversibility-gate';
import rulesKit from '@neusym/kit-rules';
import tasksKit from '@neusym/kit-tasks';
import toolGatewayKit from '@neusym/kit-tool-gateway';
import validatorsKit from '@neusym/kit-validators';
import memoryBlobsDriver from '@neusym/driver-blobs-memory';
import type { DriverDefinition } from '@neusym/sdk';
import { createBaseplateHarness } from '@neusym/testkit';

// A decision rule names a tool; a check names one call. When a check sends a call to a person (it
// cannot be undone, a rule table asks for approval), a rule that only names the tool must not answer
// for the person: it decides that call only when the operator wrote the check's code in the rule.

const TENANT = 't1';
const LARGE = 'LARGE_PAYMENT';
const FOREIGN = 'FOREIGN_PAYMENT';

const asksFor = (id: string, code: string, when: Record<string, unknown>) => ({
  id,
  point: POINT_ACTION_AUTHORIZE,
  decision: 'require_approval' as const,
  code,
  reason: `A person approves this (${code}).`,
  when: { toolName: 'pay.send', ...when },
});

async function boot(opts: { escalations?: readonly string[]; noUndo?: boolean; tables?: boolean }) {
  const h = await createBaseplateHarness({
    level: 'commit',
    // Only the kits this is about: the rest of what a commit-level workspace must have is left out.
    levelRules: [],
    driverDefinitions: new Map<string, DriverDefinition>([
      ['store', memoryStoreDriver],
      ['bus', inprocBusDriver],
      ['blobs', memoryBlobsDriver],
    ]),
    kits: [
      budgetKit,
      goalsKit,
      tasksKit,
      artifactsKit,
      validatorsKit,
      completionGateKit,
      toolGatewayKit,
      actionGateKit,
      approvalsKit,
      rulesKit,
      reversibilityGateKit,
    ],
    kitConfigs: {
      tasks: { allowedCreateRoles: ['*'] },
      approvals: {
        decisionRules: [{ id: 'payments', toolNames: ['pay.*'], ...(opts.escalations ? { escalations: opts.escalations } : {}) }],
      },
      'reversibility-gate': {
        staticPolicies: opts.noUndo
          ? [{ name: 'payments', appliesToTools: ['pay.send'], rules: [{ id: 'sent', tier: 'no_undo', toolNames: ['pay.send'] }] }]
          : [],
      },
      rules: {
        tables: opts.tables
          ? [
              {
                id: 'payments',
                domain: 'ops',
                rules: [asksFor('large', LARGE, { argGte: { amount: 1000 } }), asksFor('foreign', FOREIGN, { argEquals: { to: 'abroad' } })],
              },
            ]
          : [],
      },
    },
  });
  const paid: number[] = [];
  const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
  for (const name of ['pay.send', 'pay.hold']) {
    tools.registerTool({
      name,
      description: 'Moves money',
      effect: 'commit',
      inputSchema: { type: 'object', properties: { amount: { type: 'integer' }, to: { type: 'string' } } },
      async execute(args) {
        paid.push(args.amount as number);
        return { data: { ok: true }, untrusted: false };
      },
    });
  }
  const approvals = h.kernel.requirePort<ApprovalsPort>(APPROVALS_PORT);
  const ctx = h.kernel.createContext({ tenantId: TENANT, actorId: 'agent' });
  const person = h.kernel.createContext({ tenantId: TENANT, actorId: 'owner' });
  /** Makes the call, and answers it: its status and the approval it waits on, if any. */
  const pay = async (args: Record<string, unknown>, toolName = 'pay.send') => {
    const r = await tools.invoke(ctx, { toolName, args });
    const approval = r.status === 'require_approval' && r.wait ? await approvals.getApproval(ctx, r.wait.ref) : undefined;
    return { status: r.status, approval };
  };
  const approve = (id: string) => approvals.decideApproval(person, id, { decision: 'approved' });
  return { h, ctx, approvals, paid, pay, approve };
}

describe('Approval decision rules and calls a check sent to a person', () => {
  it('leaves an action that cannot be undone for a person, and still decides the others it names', async () => {
    const { h, approvals, ctx, paid, pay, approve } = await boot({ noUndo: true });
    try {
      const hold = await pay({ amount: 5 }, 'pay.hold');
      assert.deepEqual([hold.approval?.status, hold.approval?.decidedByRule, hold.approval?.escalations], ['approved', 'payments', undefined]);
      assert.equal((await pay({ amount: 5 }, 'pay.hold')).status, 'ok');

      const large = await pay({ amount: 5000 });
      assert.deepEqual([large.approval?.status, large.approval?.escalations], ['pending', [CODE_UNDO_TIER_NO_UNDO]]);
      assert.equal((await pay({ amount: 5000 })).approval?.id, large.approval!.id, 'asking again keeps the one request');
      assert.deepEqual(paid, [5]);
      await approve(large.approval!.id);
      assert.equal((await pay({ amount: 5000 })).status, 'ok');
      assert.deepEqual(paid, [5, 5000]);
      assert.equal((await approvals.listApprovals(ctx, { status: 'pending' })).length, 0);
    } finally {
      await h.stop();
    }
  });

  it('decides it when the rule names the check\'s code', async () => {
    const { h, paid, pay } = await boot({ noUndo: true, escalations: [CODE_UNDO_TIER_NO_UNDO] });
    try {
      const large = await pay({ amount: 5000 });
      assert.deepEqual([large.approval?.status, large.approval?.decidedByRule, large.approval?.escalations], ['approved', 'payments', [CODE_UNDO_TIER_NO_UNDO]]);
      assert.equal((await pay({ amount: 5000 })).status, 'ok');
      assert.deepEqual(paid, [5000]);
    } finally {
      await h.stop();
    }
  });

  it('needs every check answered: a code the rule names does not cover another', async () => {
    const { h, paid, pay, approve } = await boot({ tables: true, escalations: [LARGE] });
    try {
      // The rule may decide a large payment. This one is also foreign, which it may not.
      const first = await pay({ amount: 5000, to: 'abroad' });
      assert.deepEqual([first.approval?.decidedByRule, first.approval?.escalations], ['payments', [LARGE]]);
      const second = await pay({ amount: 5000, to: 'abroad' });
      assert.deepEqual([second.approval?.status, second.approval?.escalations], ['pending', [FOREIGN]]);
      assert.deepEqual(paid, []);
      await approve(second.approval!.id);
      assert.equal((await pay({ amount: 5000, to: 'abroad' })).status, 'ok');
      assert.deepEqual(paid, [5000]);
    } finally {
      await h.stop();
    }
  });

  it('asks a person when a check starts to ask after the rule approved, and spends the person\'s approval', async () => {
    const { h, ctx, approvals, paid, pay, approve } = await boot({});
    try {
      const ruled = await pay({ amount: 5000 });
      assert.deepEqual([ruled.approval?.status, ruled.approval?.decidedByRule], ['approved', 'payments']);

      const rules = h.kernel.requirePort<RulesPort>(RULES_PORT);
      const table = await rules.registerRuleTable(ctx, { name: 'late', domain: 'ops', rules: [asksFor('large', LARGE, { argGte: { amount: 1000 } })] });
      await rules.setActiveRuleTable(ctx, { ruleTableVersionId: table.id });

      const asked = await pay({ amount: 5000 });
      assert.deepEqual([asked.approval?.status, asked.approval?.escalations], ['pending', [LARGE]]);
      await approve(asked.approval!.id);
      assert.equal((await pay({ amount: 5000 })).status, 'ok');
      assert.deepEqual(paid, [5000]);
      const used = (await approvals.listApprovals(ctx, { status: 'approved' })).filter((a) => a.usedCount === 1);
      assert.deepEqual(used.map((a) => a.id), [asked.approval!.id]);
      // What is left is the rule's own approval, which does not answer the check: a person is asked again.
      assert.equal((await pay({ amount: 5000 })).approval?.status, 'pending');
      assert.deepEqual(paid, [5000]);
    } finally {
      await h.stop();
    }
  });
});
