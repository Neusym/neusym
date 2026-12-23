import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  APPROVALS_PORT,
  buildApprovalsContractCases,
  type ApprovalsPort,
} from '@neusym/contract-approvals';
import { EVENT_GOAL_REVISED, GOALS_EVENTS } from '@neusym/contract-goals';
import { GRANTS_PORT, type GrantRecord, type GrantsPort } from '@neusym/contract-grants';
import { NOTIFIER_CONTRACT, NOTIFIER_PORT, type NotifierDriver, type NotifierKitPort } from '@neusym/contract-notifier';
import { EVENT_SIGNAL_RESOLVED } from '@neusym/contract-tasks';
import { CODE_APPROVAL_USED, POINT_ACTION_AUTHORIZE } from '@neusym/contract-tools';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import cliNotifierDriver from '@neusym/driver-notifier-cli';
import memoryStoreDriver from '@neusym/driver-store-memory';
import { EMPTY_CONFIG_SCHEMA, type DriverDefinition, type KitDefinition, type RuntimeHandles } from '@neusym/sdk';
import { bootKitInIsolation } from '@neusym/testkit';
import approvalsKit from '../src/index.js';

/** A kit that asks for `port` and keeps the facade the kernel hands it. */
function probeKit(port: string, keep: (facade: unknown) => void): KitDefinition {
  return {
    manifest: {
      id: 'probe-consumer',
      version: '0.1.0',
      needs: { minLevel: 'review' },
      provides: [],
      requires: [port],
      optional: [],
      owns: [],
      collections: [],
      runs: [],
      contributes: [],
      events: { publishes: [], listens: [] },
      configSchema: EMPTY_CONFIG_SCHEMA,
    },
    create(handles) {
      keep(handles.requirePort(port));
      return {};
    },
  };
}

const drivers = (): Map<string, DriverDefinition> =>
  new Map<string, DriverDefinition>([
    ['store', memoryStoreDriver],
    ['bus', inprocBusDriver],
    ['notifier', cliNotifierDriver],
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

describe('@neusym/kit-approvals (standalone isolation & approvals@1 contract)', () => {
  for (const tc of buildApprovalsContractCases(async () => {
    const h = await bootKitInIsolation(approvalsKit, {
      level: 'commit',
      driverDefinitions: drivers(),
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

  it('hands kits every member but decideApproval, which only the host calls (hostMembers)', async () => {
    let facade: ApprovalsPort | undefined;
    const h = await bootKitInIsolation(approvalsKit, {
      level: 'commit',
      driverDefinitions: drivers(),
      stubPorts: { [GRANTS_PORT]: stubGrants() },
      extraKits: [probeKit(APPROVALS_PORT, (p) => (facade = p as ApprovalsPort))],
    });
    try {
      assert.equal(facade?.decideApproval, undefined);
      assert.equal(typeof facade?.ensureApproval, 'function');
      assert.equal(typeof h.kernel.requirePort<ApprovalsPort>(APPROVALS_PORT).decideApproval, 'function');
    } finally {
      await h.stop();
    }
  });

  it('notifies inbox on request, returns require_approval until approved, and emits signal.resolved on decision', async () => {
    const h = await bootKitInIsolation(approvalsKit, {
      level: 'commit',
      driverDefinitions: drivers(),
      stubPorts: { [GRANTS_PORT]: stubGrants() },
    });
    try {
      const requester = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1', taskId: 'task-9' });
      const approver = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'alice' });
      const approvals = h.kernel.requirePort<ApprovalsPort>(APPROVALS_PORT);
      const notifier = h.kernel.requirePort<NotifierDriver>(NOTIFIER_PORT);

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
      // The vote says the call ran on a person's approval, without naming the person.
      const used = exactAllowed.stageOutcomes.find((o) => o.vote.code === CODE_APPROVAL_USED)?.vote;
      assert.equal(used?.reason, `A person approved this call before it ran (approval "${pending.id}").`);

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

  it('an approval asked for by one actor is not used by a call with no actor, nor by another actor', async () => {
    const h = await bootKitInIsolation(approvalsKit, {
      level: 'commit',
      driverDefinitions: drivers(),
      stubPorts: { [GRANTS_PORT]: stubGrants() },
    });
    try {
      const requester = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1', taskId: 'task-9' });
      const anonymous = h.kernel.createContext({ tenantId: 'tenant-a', taskId: 'task-9' });
      const otherActor = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-2', taskId: 'task-9' });
      const approver = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'alice' });
      const approvals = h.kernel.requirePort<ApprovalsPort>(APPROVALS_PORT);
      const wire = { toolName: 'bank.wire', effect: 'commit' as const, args: { to: 'acct-1', amount: 1000 } };

      const pending = await approvals.requestApproval(requester, { toolName: wire.toolName, args: wire.args });
      assert.equal(pending.requestedBy, 'agent-1');
      // While it is pending, the pending request is not anyone else's either.
      assert.equal((await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, anonymous, wire)).code, 'APPROVAL_REQUIRED');
      await approvals.decideApproval(approver, pending.id, { decision: 'approved' });

      // A call that names no actor (same task, same arguments) cannot spend the requester's approval.
      const byAnonymous = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, anonymous, wire);
      assert.equal(byAnonymous.decision, 'require_approval');
      assert.equal(byAnonymous.code, 'APPROVAL_REQUIRED');
      const byOther = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, otherActor, wire);
      assert.equal(byOther.decision, 'require_approval');
      assert.equal(byOther.code, 'APPROVAL_REQUIRED');
      assert.equal((await approvals.getApproval(requester, pending.id))?.usedCount ?? 0, 0);

      // The requester still has it, once.
      assert.equal((await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, requester, wire)).decision, 'allow');
      assert.equal((await approvals.getApproval(requester, pending.id))?.usedCount, 1);
    } finally {
      await h.stop();
    }
  });

  it('expires a request after expireAfterMs: deciding it then wakes its task, and the same task\'s call is refused', async () => {
    const h = await bootKitInIsolation(approvalsKit, {
      level: 'commit',
      driverDefinitions: drivers(),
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
        // contract review #19: an expiry is time's doing, not a person's decision.
        { kind: 'approval', ref: pending.id, taskId: 'task-9', outcome: 'expired', byClock: true },
      ]);
    } finally {
      await h.stop();
    }
  });

  it('opens requests that never expire when expireAfterMs is 0, and keeps an expiry the request names', async () => {
    const h = await bootKitInIsolation(approvalsKit, {
      level: 'commit',
      driverDefinitions: drivers(),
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

  it("a goal revision reads only that goal's open approvals, and every list filter is answered from an index", async () => {
    let reviser!: RuntimeHandles;
    const reviserKit: KitDefinition = {
      manifest: {
        id: 'goal-reviser',
        version: '0.1.0',
        needs: { minLevel: 'review' },
        provides: [],
        requires: [],
        optional: [],
        owns: [],
        collections: [],
        runs: [],
        contributes: [],
        events: { publishes: [EVENT_GOAL_REVISED], listens: [] },
        configSchema: EMPTY_CONFIG_SCHEMA,
      },
      contracts: { events: GOALS_EVENTS },
      create(handles) {
        reviser = handles;
        return {};
      },
    };
    const h = await bootKitInIsolation(approvalsKit, {
      level: 'commit',
      driverDefinitions: drivers(),
      stubPorts: { [GRANTS_PORT]: stubGrants() },
      extraKits: [reviserKit],
    });
    try {
      const requester = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1', taskId: 'task-1' });
      const approver = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'alice' });
      const approvals = h.kernel.requirePort<ApprovalsPort>(APPROVALS_PORT);
      const ask = (goalId: string | undefined, amount: number, taskId = 'task-1') =>
        approvals.requestApproval(requester, {
          toolName: 'bank.wire',
          args: { amount },
          taskId,
          ...(goalId !== undefined ? { goalId, goalRevision: 1 } : {}),
        });
      const g1Pending = await ask('goal-1', 1);
      const g1Approved = await ask('goal-1', 2);
      await approvals.decideApproval(approver, g1Approved.id, { decision: 'approved' });
      const g1Rejected = await ask('goal-1', 3);
      await approvals.decideApproval(approver, g1Rejected.id, { decision: 'rejected' });
      const g2Pending = await ask('goal-2', 4, 'task-2');
      const noGoal = await ask(undefined, 5, 'task-2');

      // Every approvals document a store query returns while the revision is handled.
      const read: string[] = [];
      const query = h.store.query.bind(h.store);
      h.store.query = (async (tenantId: string, collection: string, filter: Parameters<typeof query>[2]) => {
        const docs = await query(tenantId, collection, filter);
        if (collection === 'approvals') read.push(...docs.map((d) => d.id));
        return docs;
      }) as typeof h.store.query;
      const reviserStore = reviser.storeFor(h.kernel.createContext({ tenantId: 'tenant-a' }));
      await reviserStore.commit({
        writes: [],
        events: [
          {
            type: EVENT_GOAL_REVISED,
            source: 'goal-reviser',
            traceId: 'trace-revise',
            payload: { goalId: 'goal-1', revision: 2, previousRevision: 1 },
          },
        ],
      });
      await h.kernel.drainEvents('tenant-a');
      h.store.query = query;

      const status = async (id: string) => (await approvals.getApproval(requester, id))?.status;
      assert.equal(await status(g1Pending.id), 'stale');
      assert.equal(await status(g1Approved.id), 'stale');
      assert.equal(await status(g1Rejected.id), 'rejected');
      assert.equal(await status(g2Pending.id), 'pending');
      assert.equal(await status(noGoal.id), 'pending');
      // Only goal-1's open approvals were read: not its decided one, nor any other goal's.
      assert.deepEqual([...new Set(read)].sort(), [g1Pending.id, g1Approved.id].sort());

      // Each filter combination returns exactly its approvals, in id order.
      const ids = async (filter: Parameters<ApprovalsPort['listApprovals']>[1]) =>
        (await approvals.listApprovals(requester, filter)).map((a) => a.id);
      const sorted = (...xs: string[]) => [...xs].sort();
      assert.deepEqual(await ids({ goalId: 'goal-1' }), sorted(g1Pending.id, g1Approved.id, g1Rejected.id));
      assert.deepEqual(await ids({ goalId: 'goal-1', status: 'stale' }), sorted(g1Pending.id, g1Approved.id));
      assert.deepEqual(await ids({ taskId: 'task-2' }), sorted(g2Pending.id, noGoal.id));
      assert.deepEqual(await ids({ taskId: 'task-2', status: 'pending' }), sorted(g2Pending.id, noGoal.id));
      assert.deepEqual(await ids({ taskId: 'task-1', status: 'pending' }), []);
      assert.deepEqual(await ids({ goalId: 'goal-2', taskId: 'task-2' }), [g2Pending.id]);
      assert.deepEqual(await ids({ status: 'pending' }), sorted(g2Pending.id, noGoal.id));
      assert.equal((await ids(undefined)).length, 5);
    } finally {
      await h.stop();
    }
  });

  it("review #2: a kit cannot reach another tenant's notices through its notifier@1 port", async () => {
    // A second kit holding notifier@1, the way approvals does: what its port lets it do is what any kit can do.
    let probe!: RuntimeHandles;
    const probeKit: KitDefinition = {
      manifest: {
        id: 'notice-probe',
        version: '0.1.0',
        needs: { minLevel: 'review' },
        provides: [],
        requires: [NOTIFIER_PORT],
        optional: [],
        owns: [],
        collections: [],
        runs: [],
        contributes: [],
        events: { publishes: [], listens: [] },
        configSchema: EMPTY_CONFIG_SCHEMA,
      },
      contracts: { ports: [NOTIFIER_CONTRACT] },
      create(handles) {
        probe = handles;
        return {};
      },
    };
    const h = await bootKitInIsolation(approvalsKit, {
      level: 'commit',
      driverDefinitions: drivers(),
      stubPorts: { [GRANTS_PORT]: stubGrants() },
      extraKits: [probeKit],
    });
    try {
      const tenantA = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1' });
      const tenantB = h.kernel.createContext({ tenantId: 'tenant-b', actorId: 'agent-2' });
      // Tenant A's approval request notifies through the approvals kit's own bound port.
      const pending = await h.kernel
        .requirePort<ApprovalsPort>(APPROVALS_PORT)
        .requestApproval(tenantA, { toolName: 'bank.wire', args: { amount: 1000 } });
      const host = h.kernel.requirePort<NotifierDriver>(NOTIFIER_PORT);
      const [noticeA] = await host.listNotices({ tenantId: 'tenant-a' });
      assert.equal(noticeA?.ref, pending.id);

      const port = probe.requirePort<NotifierKitPort>(NOTIFIER_PORT);
      const mismatch = (err: unknown) => (err as { code?: unknown }).code === 'CONTEXT_TENANT_MISMATCH';
      // Naming tenant A from a tenant B context is refused before the driver is called.
      await assert.rejects(async () => port.listNotices(tenantB, { tenantId: 'tenant-a' }), mismatch);
      await assert.rejects(async () => port.acknowledge(tenantB, 'tenant-a', noticeA!.id), mismatch);
      await assert.rejects(
        async () =>
          port.notify(tenantB, { tenantId: 'tenant-a', kind: 'escalation', ref: 'x', title: 'spoof', summary: 'spoof' }),
        mismatch
      );
      // A copy of the context retargeted at tenant A is refused too.
      await assert.rejects(async () => port.listNotices({ ...tenantB, tenantId: 'tenant-a' }, { tenantId: 'tenant-a' }), mismatch);

      // Within its own tenant, tenant B sees no notice of tenant A's and cannot acknowledge one by its id.
      assert.deepEqual(await port.listNotices(tenantB, { tenantId: 'tenant-b' }), []);
      assert.equal(await port.acknowledge(tenantB, 'tenant-b', noticeA!.id), false);
      // A filter that names no tenant is the context's tenant's.
      assert.deepEqual(await port.listNotices(tenantB, {} as { tenantId: string }), []);
      assert.deepEqual(
        (await port.listNotices(tenantA, {} as { tenantId: string })).map((n) => n.id),
        [noticeA!.id]
      );

      // Tenant A's notice is untouched; tenant A itself can acknowledge it.
      assert.equal((await host.listNotices({ tenantId: 'tenant-a', acknowledged: false })).length, 1);
      assert.equal(await port.acknowledge(tenantA, 'tenant-a', noticeA!.id), true);
    } finally {
      await h.stop();
    }
  });
});
