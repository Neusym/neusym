import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  APPROVALS_PORT,
  buildApprovalsContractCases,
  type ApprovalsPort,
} from '@nsym/contract-approvals';
import { GRANTS_PORT, type GrantRecord, type GrantsPort } from '@nsym/contract-grants';
import { NOTIFIER_PORT, type NotifierEngine } from '@nsym/contract-notifier';
import { EVENT_SIGNAL_RESOLVED } from '@nsym/contract-tasks';
import { POINT_ACTION_AUTHORIZE } from '@nsym/contract-tools';
import inprocBusEngine from '@nsym/engine-bus-inproc';
import cliNotifierEngine from '@nsym/engine-notifier-cli';
import memoryStoreEngine from '@nsym/engine-store-memory';
import type { EngineDefinition } from '@nsym/sdk';
import { bootKitInIsolation } from '@nsym/testkit';
import approvalsKit from '../src/index.js';

const engines = (): Map<string, EngineDefinition> =>
  new Map<string, EngineDefinition>([
    ['store', memoryStoreEngine],
    ['bus', inprocBusEngine],
    ['notifier', cliNotifierEngine],
  ]);

function stubGrants(): GrantsPort {
  let seq = 0;
  const map = new Map<string, GrantRecord>();
  return {
    async issueGrant(ctx, input) {
      const id = `g-${++seq}`;
      const rec: GrantRecord = {
        id,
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
      map.set(id, rec);
      return rec;
    },
    async revokeGrant(_ctx, id, reason) {
      const g = map.get(id)!;
      const rev: GrantRecord = { ...g, status: 'revoked', revokedReason: reason };
      map.set(id, rev);
      return rev;
    },
    async getGrant(_ctx, id) {
      return map.get(id);
    },
    async listGrants() {
      return [...map.values()];
    },
    async issueStandingSeal() {
      throw new Error('unused');
    },
    async revokeStandingSeal() {
      throw new Error('unused');
    },
  };
}

describe('@nsym/kit-approvals (standalone isolation & approvals@1 contract)', () => {
  for (const tc of buildApprovalsContractCases(async () => {
    const h = await bootKitInIsolation(approvalsKit, {
      level: 'commit',
      engineDefinitions: engines(),
      stubPorts: { [GRANTS_PORT]: stubGrants() },
    });
    return {
      approvals: h.kernel.requirePort<ApprovalsPort>(APPROVALS_PORT),
      requesterCtx: h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1' }),
      approverCtx: h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'human-approver' }),
      otherTenantCtx: h.kernel.createContext({ tenantId: 'tenant-b', actorId: 'other' }),
      cleanup: () => h.stop(),
    };
  })) {
    it(tc.name, async () => {
      await tc.run();
    });
  }

  it('notifies inbox on request, returns require_approval until approved, and emits signal.resolved on decision', async () => {
    const h = await bootKitInIsolation(approvalsKit, {
      level: 'commit',
      engineDefinitions: engines(),
      stubPorts: { [GRANTS_PORT]: stubGrants() },
    });
    try {
      const requester = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1', taskId: 'task-9' });
      const approver = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'alice' });
      const approvals = h.kernel.requirePort<ApprovalsPort>(APPROVALS_PORT);
      const notifier = h.kernel.requirePort<NotifierEngine>(NOTIFIER_PORT);

      // Before any approval exists -> require_approval
      const beforeReq = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, requester, {
        toolName: 'bank.wire',
        effect: 'commit',
        args: { to: 'acct-1', amount: 1000 },
      });
      assert.equal(beforeReq.decision, 'require_approval');
      assert.equal(beforeReq.code, 'APPROVAL_REQUIRED');

      // Request approval -> notifies CLI inbox and guard returns APPROVAL_PENDING
      const pending = await approvals.requestApproval(requester, {
        toolName: 'bank.wire',
        args: { to: 'acct-1', amount: 1000 },
        reason: 'Wire invoice #9',
      });
      const notices = await notifier.listNotices({ tenantId: 'tenant-a' });
      assert.equal(notices.length, 1);
      assert.equal(notices[0]?.ref, pending.id);

      const whilePending = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, requester, {
        toolName: 'bank.wire',
        effect: 'commit',
        args: { to: 'acct-1', amount: 1000 },
      });
      assert.equal(whilePending.decision, 'require_approval');
      assert.equal(whilePending.code, 'APPROVAL_PENDING');

      // Approve -> emits signal.resolved and allows exact parameters, while changed parameters still require approval!
      await approvals.decideApproval(approver, pending.id, { decision: 'approved' });
      const signals = await h.kernel.readEvents('tenant-a', { types: [EVENT_SIGNAL_RESOLVED] });
      assert.equal(signals.length, 1);
      assert.deepEqual(signals[0]?.payload, {
        kind: 'approval',
        ref: pending.id,
        taskId: 'task-9',
        outcome: 'approved',
      });

      const exactAllowed = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, requester, {
        toolName: 'bank.wire',
        effect: 'commit',
        args: { to: 'acct-1', amount: 1000 },
      });
      assert.equal(exactAllowed.decision, 'allow');

      // Replaying the exact same commit action after Phase 2 approval consumption requires a fresh approval
      const replayAttempt = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, requester, {
        toolName: 'bank.wire',
        effect: 'commit',
        args: { to: 'acct-1', amount: 1000 },
      });
      assert.equal(replayAttempt.decision, 'require_approval');
      assert.equal(replayAttempt.code, 'APPROVAL_REQUIRED');

      const changedAmount = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, requester, {
        toolName: 'bank.wire',
        effect: 'commit',
        args: { to: 'acct-1', amount: 9999 },
      });
      assert.equal(changedAmount.decision, 'require_approval');

      // Target-state hash requires currentTargetStateHash to be supplied on approval
      const withTargetHash = await approvals.requestApproval(requester, {
        toolName: 'bank.wire',
        args: { to: 'acct-2', amount: 500 },
        targetStateHash: 'sha256-state-v1',
      });
      await assert.rejects(
        () => approvals.decideApproval(approver, withTargetHash.id, { decision: 'approved' }),
        (err: unknown) => (err as { code?: string }).code === 'APPROVAL_TARGET_STATE_CHANGED'
      );
    } finally {
      await h.stop();
    }
  });
  it('expires a request after expireAfterMs: deciding it then wakes its task, and the same task\'s call is refused', async () => {
    const h = await bootKitInIsolation(approvalsKit, {
      level: 'commit',
      engineDefinitions: engines(),
      stubPorts: { [GRANTS_PORT]: stubGrants() },
      kitConfig: { expireAfterMs: 60_000 },
    });
    try {
      const requester = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1', taskId: 'task-9' });
      const otherTask = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1', taskId: 'task-10' });
      const approver = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'alice' });
      const approvals = h.kernel.requirePort<ApprovalsPort>(APPROVALS_PORT);
      const wire = { toolName: 'bank.wire', effect: 'commit' as const, args: { to: 'acct-1', amount: 1000 } };

      const pending = await approvals.ensureApproval(requester, { toolName: wire.toolName, args: wire.args });
      assert.equal(pending.expiresAtMs, requester.nowMs() + 60_000);
      assert.equal((await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, requester, wire)).code, 'APPROVAL_PENDING');

      h.clock.advance(60_000);
      // Past its time, the request is refused for the task that waited on it, never put to a person
      // again; another task's call still needs an approval of its own.
      const refused = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, requester, wire);
      assert.equal(refused.decision, 'deny');
      assert.equal(refused.code, 'APPROVAL_EXPIRED');
      assert.equal((await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, otherTask, wire)).decision, 'require_approval');

      // Deciding it now expires it and wakes the task that waited on it.
      await assert.rejects(
        () => approvals.decideApproval(approver, pending.id, { decision: 'approved' }),
        (err: unknown) => (err as { code?: string }).code === 'APPROVAL_EXPIRED'
      );
      assert.equal((await approvals.getApproval(requester, pending.id))?.status, 'expired');
      const signals = await h.kernel.readEvents('tenant-a', { types: [EVENT_SIGNAL_RESOLVED] });
      assert.deepEqual(signals.map((e) => e.payload), [
        { kind: 'approval', ref: pending.id, taskId: 'task-9', outcome: 'expired' },
      ]);
    } finally {
      await h.stop();
    }
  });

  it('opens requests that never expire when expireAfterMs is 0, and keeps an expiry the request names', async () => {
    const h = await bootKitInIsolation(approvalsKit, {
      level: 'commit',
      engineDefinitions: engines(),
      stubPorts: { [GRANTS_PORT]: stubGrants() },
      kitConfig: { expireAfterMs: 0 },
    });
    try {
      const requester = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1' });
      const approvals = h.kernel.requirePort<ApprovalsPort>(APPROVALS_PORT);
      const open = await approvals.requestApproval(requester, { toolName: 'bank.wire', args: { amount: 1 } });
      assert.equal(open.expiresAtMs, undefined);
      const named = await approvals.requestApproval(requester, {
        toolName: 'bank.wire',
        args: { amount: 2 },
        expiresAtMs: requester.nowMs() + 5,
      });
      assert.equal(named.expiresAtMs, requester.nowMs() + 5);
    } finally {
      await h.stop();
    }
  });
});
