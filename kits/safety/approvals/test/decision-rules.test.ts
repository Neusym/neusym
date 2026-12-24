import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { APPROVALS_PORT, EVENT_APPROVAL_DECIDED, type ApprovalsPort } from '@neusym/contract-approvals';
import { BUDGET_PORT } from '@neusym/contract-budget';
import { GOALS_PORT } from '@neusym/contract-goals';
import { GRANTS_PORT, type GrantRecord, type GrantsPort, type IssueGrantInput } from '@neusym/contract-grants';
import { NOTIFIER_PORT, type NotifierDriver } from '@neusym/contract-notifier';
import { computeReviewBindingHash, REVIEW_PORT } from '@neusym/contract-review';
import { CODE_APPROVAL_USED, POINT_ACTION_AUTHORIZE } from '@neusym/contract-tools';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import cliNotifierDriver from '@neusym/driver-notifier-cli';
import memoryStoreDriver from '@neusym/driver-store-memory';
import { sha256Hex, stableJson, type DriverDefinition, type RuntimeContext } from '@neusym/sdk';
import { bootKitInIsolation } from '@neusym/testkit';
import approvalsKit from '../src/index.js';

// The operator's config decides named approvals: a rule approves a request as `rule:<id>` when it
// names the tool, the goal holds its labels, and (when asked) the same call has an approved review.

const drivers = (): Map<string, DriverDefinition> =>
  new Map<string, DriverDefinition>([
    ['store', memoryStoreDriver],
    ['bus', inprocBusDriver],
    ['notifier', cliNotifierDriver],
  ]);

function stubGrants(): GrantsPort {
  let seq = 0;
  return {
    async issueGrant(ctx: RuntimeContext, input: IssueGrantInput) {
      const rec: GrantRecord = {
        id: `g-${++seq}`,
        tenantId: ctx.tenantId,
        version: 1,
        policyVersion: input.policyVersion ?? 'v1',
        status: 'active',
        tools: [...input.tools],
        effects: input.effects ?? ['commit'],
        usedCount: 0,
        createdAt: ctx.nowIso(),
        updatedAt: ctx.nowIso(),
      };
      return rec;
    },
    async revokeGrant(_ctx: RuntimeContext, id: string) {
      return { id } as GrantRecord;
    },
    async getGrant() {
      return undefined;
    },
    async listGrants() {
      return [];
    },
  } as unknown as GrantsPort;
}

const RULES = [
  { id: 'ship-labelled', toolNames: ['release.*'], goalLabels: { lane: 'auto' }, maxPerDay: 2 },
  { id: 'merge-reviewed', toolNames: ['change.merge'], requireApprovedReview: true },
];

async function boot(opts: { rules?: unknown; killSwitch?: boolean; reviewed?: Set<string> } = {}) {
  const goals = new Map<string, { id: string; status: string; revision: number; labels?: Record<string, string> }>([
    ['goal-auto', { id: 'goal-auto', status: 'active', revision: 1, labels: { lane: 'auto' } }],
    ['goal-manual', { id: 'goal-manual', status: 'active', revision: 1, labels: { lane: 'manual' } }],
  ]);
  const reviewed = opts.reviewed ?? new Set<string>();
  const h = await bootKitInIsolation(approvalsKit, {
    level: 'commit',
    driverDefinitions: drivers(),
    kitConfig: { decisionRules: opts.rules ?? RULES },
    stubPorts: {
      [GRANTS_PORT]: stubGrants(),
      [GOALS_PORT]: { getGoal: async (_ctx: unknown, id: string) => goals.get(id) },
      [BUDGET_PORT]: { isKillSwitchEnabled: async () => opts.killSwitch === true },
      [REVIEW_PORT]: {
        getLatestForBinding: async (_ctx: unknown, binding: string) => (reviewed.has(binding) ? { status: 'approved' } : undefined),
      },
    },
  });
  const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'agent-1', taskId: 'task-1' });
  return { h, ctx, approvals: h.kernel.requirePort<ApprovalsPort>(APPROVALS_PORT), notifier: h.kernel.requirePort<NotifierDriver>(NOTIFIER_PORT) };
}

describe('@neusym/kit-approvals: decision rules', () => {
  it('approves a request a rule names as rule:<id>, on the record, and leaves others to a person', async () => {
    const { h, ctx, approvals, notifier } = await boot();
    try {
      const args = { version: '1.2.0' };
      const ruled = await approvals.ensureApproval(ctx, { toolName: 'release.publish', args, goalId: 'goal-auto' });
      assert.deepEqual([ruled.status, ruled.decidedBy, ruled.decidedByRule], ['approved', 'rule:ship-labelled', 'ship-labelled']);
      assert.ok(ruled.grantId, 'a person\'s approval and a rule\'s issue the same single-use grant');
      const decided = (await h.kernel.readEvents('t1', { types: [EVENT_APPROVAL_DECIDED] })).map((e) => e.payload as { decidedBy?: string; ruleId?: string });
      assert.deepEqual(decided, [{ ...decided[0], decidedBy: 'rule:ship-labelled', ruleId: 'ship-labelled' }]);
      assert.ok((await notifier.listNotices({ tenantId: 't1', kind: 'approval_decided' })).some((n) => n.ref === ruled.id));
      // The approved call is the exact one asked for: the guard lets it through once.
      const allowed = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, { toolName: 'release.publish', effect: 'commit', args, goalId: 'goal-auto' });
      assert.notEqual(allowed.decision, 'require_approval');
      // It never passes a rule's approval off as a person's.
      assert.match(
        allowed.stageOutcomes.find((o) => o.vote.code === CODE_APPROVAL_USED)?.vote.reason ?? '',
        /^Rule "ship-labelled" in the workspace config approved this call before it ran; no person did/
      );

      // Another tool, or a goal without the labels, waits for a person.
      const otherTool = await approvals.ensureApproval(ctx, { toolName: 'bank.wire', args: { n: 1 }, goalId: 'goal-auto' });
      const otherGoal = await approvals.ensureApproval(ctx, { toolName: 'release.publish', args: { version: '9' }, goalId: 'goal-manual' });
      const noGoal = await approvals.ensureApproval(ctx, { toolName: 'release.publish', args: { version: '10' } });
      assert.deepEqual([otherTool.status, otherGoal.status, noGoal.status], ['pending', 'pending', 'pending']);
    } finally {
      await h.stop();
    }
  });

  it('asks for an approved review of exactly the call when the rule says so', async () => {
    const args = { change: 7, revision: 'abc' };
    const binding = computeReviewBindingHash({ subjectKind: 'action', subjectId: 'change.merge', artifactDigests: [], argsHash: sha256Hex(stableJson(args)) });
    const without = await boot();
    try {
      assert.equal((await without.approvals.ensureApproval(without.ctx, { toolName: 'change.merge', args })).status, 'pending');
    } finally {
      await without.h.stop();
    }
    const withReview = await boot({ reviewed: new Set([binding]) });
    try {
      const merged = await withReview.approvals.ensureApproval(withReview.ctx, { toolName: 'change.merge', args });
      assert.deepEqual([merged.status, merged.decidedByRule], ['approved', 'merge-reviewed']);
      // A review of other arguments does not count.
      assert.equal((await withReview.approvals.ensureApproval(withReview.ctx, { toolName: 'change.merge', args: { ...args, revision: 'def' } })).status, 'pending');
    } finally {
      await withReview.h.stop();
    }
  });

  it('stops at maxPerDay, decides nothing under the kill switch, and never a multi-approver request', async () => {
    const { h, ctx, approvals } = await boot();
    try {
      const statuses = [];
      for (let i = 0; i < 3; i++) statuses.push((await approvals.ensureApproval(ctx, { toolName: 'release.publish', args: { v: i }, goalId: 'goal-auto' })).status);
      assert.deepEqual(statuses, ['approved', 'approved', 'pending'], 'the third waits for a person');
      const multi = await approvals.ensureApproval(ctx, { toolName: 'release.publish', args: { v: 'm' }, goalId: 'goal-auto', requiredApprovers: 2 });
      assert.equal(multi.status, 'pending');
    } finally {
      await h.stop();
    }
    const frozen = await boot({ killSwitch: true });
    try {
      assert.equal((await frozen.approvals.ensureApproval(frozen.ctx, { toolName: 'release.publish', args: { v: 1 }, goalId: 'goal-auto' })).status, 'pending');
    } finally {
      await frozen.h.stop();
    }
  });

  it('decides requests that come at the same moment, up to maxPerDay and never past it', async () => {
    const { h, ctx, approvals } = await boot({ rules: [{ id: 'r', toolNames: ['release.*'], maxPerDay: 8 }] });
    try {
      const asked = await Promise.all(
        Array.from({ length: 12 }, (_, v) => approvals.ensureApproval(ctx, { toolName: 'release.publish', args: { v } }))
      );
      const count = (status: string) => asked.filter((r) => r.status === status).length;
      assert.deepEqual([count('approved'), count('pending')], [8, 4]);
    } finally {
      await h.stop();
    }
  });

  it('leaves a request another check sent to a person, unless the rule names every such code', async () => {
    const own = { by: 'approvals:commit-approval', code: 'APPROVAL_REQUIRED' };
    const noUndo = { by: 'reversibility-gate:undo-tier-gate', code: 'UNDO_TIER_NO_UNDO' };
    // A rule table may use the same code as this kit's own guard: who asked is what counts.
    const table = { by: 'rules:action-rules', code: 'APPROVAL_REQUIRED' };
    const status = async (rule: object, askedBy: readonly { by: string; code: string }[]) => {
      const { h, ctx, approvals } = await boot({ rules: [{ id: 'r', toolNames: ['release.*'], ...rule }] });
      try {
        const req = await approvals.ensureApproval(ctx, { toolName: 'release.publish', args: {}, askedBy });
        return [req.status, req.escalations];
      } finally {
        await h.stop();
      }
    };
    assert.deepEqual(await status({}, [own]), ['approved', undefined]);
    assert.deepEqual(await status({}, [own, noUndo]), ['pending', ['UNDO_TIER_NO_UNDO']]);
    assert.deepEqual(await status({}, [table, own]), ['pending', ['APPROVAL_REQUIRED']]);
    assert.deepEqual(await status({ escalations: ['UNDO_TIER_NO_UNDO'] }, [own, noUndo]), ['approved', ['UNDO_TIER_NO_UNDO']]);
    assert.deepEqual(await status({ escalations: ['UNDO_TIER_NO_UNDO'] }, [noUndo, table]), ['pending', ['UNDO_TIER_NO_UNDO', 'APPROVAL_REQUIRED']]);
  });

  it('changes nothing without rules, and refuses a rule id used twice', async () => {
    const { h, ctx, approvals } = await boot({ rules: [] });
    try {
      assert.equal((await approvals.ensureApproval(ctx, { toolName: 'release.publish', args: {}, goalId: 'goal-auto' })).status, 'pending');
    } finally {
      await h.stop();
    }
    await assert.rejects(() => boot({ rules: [RULES[0], RULES[0]] }), /used twice/);
  });
});
