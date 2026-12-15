import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildGrantsContractCases,
  CODE_STANDING_SEAL_COMMIT_FORBIDDEN,
  EVENT_STANDING_SEAL_CHANGED,
  GRANTS_CONTRACT,
  GRANTS_PORT,
  type GrantsPort,
} from '@neusym/contract-grants';
import { POINT_ACTION_AUTHORIZE } from '@neusym/contract-tools';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryStoreDriver from '@neusym/driver-store-memory';
import { EMPTY_CONFIG_SCHEMA, type DriverDefinition, type KitDefinition, type RuntimeHandles } from '@neusym/sdk';
import { bootKitInIsolation } from '@neusym/testkit';
import actionGateKit from '../src/index.js';

const drivers = (): Map<string, DriverDefinition> =>
  new Map<string, DriverDefinition>([
    ['store', memoryStoreDriver],
    ['bus', inprocBusDriver],
  ]);

describe('@neusym/kit-action-gate (standalone isolation & grants@1 contract)', () => {
  for (const tc of buildGrantsContractCases(async () => {
    const h = await bootKitInIsolation(actionGateKit, { level: 'execute', driverDefinitions: drivers() });
    return {
      grants: h.kernel.requirePort<GrantsPort>(GRANTS_PORT),
      ctx: h.kernel.createContext({ tenantId: 'tenant-a' }),
      otherTenantCtx: h.kernel.createContext({ tenantId: 'tenant-b' }),
      cleanup: () => h.stop(),
    };
  })) {
    it(tc.name, async () => {
      await tc.run();
    });
  }

  it('allows read/draft without grant, requires grant for execute, enforces maxUses and blocks after revoke', async () => {
    const h = await bootKitInIsolation(actionGateKit, { level: 'execute', driverDefinitions: drivers() });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1' });
      const grants = h.kernel.requirePort<GrantsPort>(GRANTS_PORT);

      // Read & draft allowed by authority without grant
      assert.equal(
        (await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, { toolName: 'crm.get', effect: 'read', args: {} })).decision,
        'allow'
      );
      assert.equal(
        (await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, { toolName: 'artifacts.save', effect: 'draft', args: {} })).decision,
        'allow'
      );

      // Execute denied without grant
      const noGrant = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, {
        toolName: 'crm.update',
        effect: 'execute',
        args: { id: '1' },
      });
      assert.equal(noGrant.decision, 'deny');
      assert.equal(noGrant.code, 'GRANT_REQUIRED');

      // Issue grant with maxUses: 2
      const grant = await grants.issueGrant(ctx, {
        policyVersion: 'pol-42',
        tools: ['crm.update'],
        effects: ['execute'],
        maxUses: 2,
      });

      const first = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, {
        toolName: 'crm.update',
        effect: 'execute',
        args: { id: '1' },
      });
      assert.equal(first.decision, 'allow');
      assert.equal((await grants.getGrant(ctx, grant.id))?.usedCount, 1);

      // Revoke mid-run -> next execute denied with GRANT_REVOKED
      await grants.revokeGrant(ctx, grant.id, 'revoked mid-run');
      const afterRevoke = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, {
        toolName: 'crm.update',
        effect: 'execute',
        args: { id: '2' },
      });
      assert.equal(afterRevoke.decision, 'deny');
      assert.equal(afterRevoke.code, 'GRANT_REVOKED');
    } finally {
      await h.stop();
    }
  });

  it('holds a commit with no usable grant for approval, and still denies one whose grant was revoked', async () => {
    const h = await bootKitInIsolation(actionGateKit, { level: 'commit', driverDefinitions: drivers() });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1' });
      const grants = h.kernel.requirePort<GrantsPort>(GRANTS_PORT);
      const pay = { toolName: 'bank.send_payment', effect: 'commit' as const, args: { to: 'acme', amount: 120 } };

      // No grant yet: an approval issues it, so the action waits instead of being denied.
      const noGrant = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, pay);
      assert.equal(noGrant.decision, 'require_approval');
      assert.equal(noGrant.code, 'GRANT_REQUIRED');

      // The single-use grant an approval issues allows the call once; after that a new approval is needed.
      const grant = await grants.issueGrant(ctx, {
        policyVersion: 'approval-v1',
        actorId: 'agent-1',
        tools: ['bank.send_payment'],
        effects: ['commit'],
        maxUses: 1,
      });
      assert.equal((await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, pay)).decision, 'allow');
      // The spent grant left the active set, so the next call asks for an approval as if it never had one.
      const spent = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, pay);
      assert.equal(spent.decision, 'require_approval');
      assert.equal(spent.code, 'GRANT_REQUIRED');

      // A revoked grant is a decision against the action, not a missing approval.
      const refund = { toolName: 'bank.refund', effect: 'commit' as const, args: { to: 'acme', amount: 40 } };
      const refundGrant = await grants.issueGrant(ctx, {
        policyVersion: 'approval-v1',
        actorId: 'agent-1',
        tools: ['bank.refund'],
        effects: ['commit'],
        maxUses: 1,
      });
      await grants.revokeGrant(ctx, refundGrant.id, 'approval went stale');
      const revoked = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, refund);
      assert.equal(revoked.decision, 'deny');
      assert.equal(revoked.code, 'GRANT_REVOKED');
      assert.ok(grant.id !== refundGrant.id);
    } finally {
      await h.stop();
    }
  });
  it('moves a used-up grant to spent and an expired one to expired, so neither stays in the active set', async () => {
    const h = await bootKitInIsolation(actionGateKit, { level: 'commit', driverDefinitions: drivers() });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-1' });
      const grants = h.kernel.requirePort<GrantsPort>(GRANTS_PORT);
      const pay = { toolName: 'bank.send_payment', effect: 'commit' as const, args: { to: 'acme', amount: 120 } };
      const activeIds = async () => (await grants.listGrants(ctx, { status: 'active' })).map((g) => g.id);

      // A single-use grant leaves the active set on the call that spends it.
      const single = await grants.issueGrant(ctx, { tools: ['bank.send_payment'], effects: ['commit'], maxUses: 1 });
      assert.equal((await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, pay)).decision, 'allow');
      const spent = await grants.getGrant(ctx, single.id);
      assert.equal(spent?.status, 'spent');
      assert.equal(spent?.usedCount, 1);
      assert.deepEqual(await activeIds(), []);
      // Spent is not revoked: the next call waits for a new approval instead of being denied.
      assert.equal((await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, pay)).decision, 'require_approval');

      // A grant with uses left stays active; it is spent on its last use.
      const double = await grants.issueGrant(ctx, { tools: ['crm.update'], effects: ['execute'], maxUses: 2 });
      const update = { toolName: 'crm.update', effect: 'execute' as const, args: { id: '1' } };
      assert.equal((await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, update)).decision, 'allow');
      assert.equal((await grants.getGrant(ctx, double.id))?.status, 'active');
      assert.equal((await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, update)).decision, 'allow');
      assert.equal((await grants.getGrant(ctx, double.id))?.status, 'spent');
      const third = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, update);
      assert.equal(third.decision, 'deny');
      assert.equal(third.code, 'GRANT_REQUIRED');

      // An expired grant is denied at once, and leaves the active set when the next grant is issued.
      const shortLived = await grants.issueGrant(ctx, {
        tools: ['crm.delete'],
        effects: ['execute'],
        expiresAtMs: h.clock.nowMs() + 1_000,
      });
      h.clock.advance(1_000);
      const expired = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, { toolName: 'crm.delete', effect: 'execute', args: {} });
      assert.equal(expired.decision, 'deny');
      assert.equal(expired.code, 'GRANT_EXPIRED');
      const next = await grants.issueGrant(ctx, { tools: ['crm.read_all'], effects: ['execute'] });
      assert.equal((await grants.getGrant(ctx, shortLived.id))?.status, 'expired');
      assert.deepEqual(await activeIds(), [next.id]);

      // A revoke still lands on an ended grant: an operator's denial is recorded whatever the grant's state.
      assert.equal((await grants.revokeGrant(ctx, single.id, 'operator')).status, 'revoked');
    } finally {
      await h.stop();
    }
  });

  it('a kit reading grants@1 cannot issue or revoke a standing seal; the host can', async () => {
    let reader: RuntimeHandles | undefined;
    const readerKit: KitDefinition = {
      manifest: {
        id: 'grant-reader',
        version: '0.1.0',
        needs: { minLevel: 'review' },
        provides: [],
        requires: [GRANTS_PORT],
        optional: [],
        owns: [],
        collections: [],
        runs: [],
        contributes: [],
        events: { publishes: [], listens: [] },
        configSchema: EMPTY_CONFIG_SCHEMA,
      },
      contracts: { ports: [GRANTS_CONTRACT] },
      create: (handles) => {
        reader = handles;
        return {};
      },
    };
    const h = await bootKitInIsolation(actionGateKit, { level: 'execute', driverDefinitions: drivers(), extraKits: [readerKit] });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'ops-1' });
      const seal = await h.kernel.requirePort<GrantsPort>(GRANTS_PORT).issueStandingSeal(ctx, { workKind: 'nightly', tools: ['crm.update'] });
      const viaKit = reader!.requirePort<GrantsPort>(GRANTS_PORT) as Partial<GrantsPort>;
      assert.equal(viaKit.issueStandingSeal, undefined);
      assert.equal(viaKit.revokeStandingSeal, undefined);
      assert.equal((await viaKit.getStandingSeal!(ctx, seal.id))?.active, true);
    } finally {
      await h.stop();
    }
  });

  it('contract review #5: a standing seal never authorizes a commit, and its issue, replacement and revoke are on the log', async () => {
    const h = await bootKitInIsolation(actionGateKit, {
      level: 'execute',
      driverDefinitions: drivers(),
      kitConfig: { standingSealMode: 'enforce' },
    });
    try {
      const op = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'operator' });
      const agent = h.kernel.createContext({ tenantId: 'tenant-a', actorId: 'agent-7' });
      const grants = h.kernel.requirePort<GrantsPort>(GRANTS_PORT);
      const authorize = (toolName: string, effect: 'execute' | 'commit') =>
        h.kernel.runGuards(POINT_ACTION_AUTHORIZE, agent, { toolName, effect, args: {} });

      await assert.rejects(
        grants.issueStandingSeal(op, { workKind: 'nightly-report', tools: ['bank.pay'], effects: ['execute', 'commit'] }),
        (err: unknown) => (err as { code?: unknown }).code === CODE_STANDING_SEAL_COMMIT_FORBIDDEN
      );
      const seal = await grants.issueStandingSeal(op, { workKind: 'nightly-report', tools: ['crm.update', 'bank.pay'] });
      assert.equal((await authorize('crm.update', 'execute')).decision, 'allow');

      // A seal record written before this rule (listing commit) still never authorizes a commit.
      await h.store.commit({
        tenantId: 'tenant-a',
        writes: [
          {
            kind: 'put',
            collection: 'standing_seals',
            id: 'legacy-seal',
            data: { ...seal, id: 'legacy-seal', effects: ['execute', 'commit'] },
            expectedVersion: 0,
          },
        ],
      });
      assert.notEqual((await authorize('bank.pay', 'commit')).decision, 'allow');

      // A replaced seal covers what the replacement names from the next call on.
      assert.notEqual((await authorize('docs.write', 'execute')).decision, 'allow');
      await grants.replaceStandingSeal!(op, { id: seal.id, workKind: 'nightly-report', tools: ['crm.update', 'docs.write'] });
      assert.equal((await authorize('docs.write', 'execute')).decision, 'allow');
      assert.deepEqual((await grants.getStandingSeal!(op, seal.id))?.tools, ['crm.update', 'docs.write']);

      await grants.revokeStandingSeal(op, seal.id);
      const changes = (await h.store.readEvents({ tenantId: 'tenant-a' }))
        .filter((e) => e.type === EVENT_STANDING_SEAL_CHANGED)
        .map((e) => [(e.payload as { sealId: string }).sealId, (e.payload as { action: string }).action]);
      assert.deepEqual(changes, [
        [seal.id, 'issued'],
        [seal.id, 'replaced'],
        [seal.id, 'revoked'],
      ]);
    } finally {
      await h.stop();
    }
  });
});
