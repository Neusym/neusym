import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildGrantsContractCases,
  CODE_STANDING_SEAL_COMMIT_FORBIDDEN,
  EVENT_STANDING_SEAL_CHANGED,
  GRANTS_PORT,
  type GrantsPort,
} from '@nsym/contract-grants';
import { POINT_ACTION_AUTHORIZE } from '@nsym/contract-tools';
import inprocBusEngine from '@nsym/engine-bus-inproc';
import memoryStoreEngine from '@nsym/engine-store-memory';
import type { EngineDefinition } from '@nsym/sdk';
import { bootKitInIsolation } from '@nsym/testkit';
import actionGateKit from '../src/index.js';

const engines = (): Map<string, EngineDefinition> =>
  new Map<string, EngineDefinition>([
    ['store', memoryStoreEngine],
    ['bus', inprocBusEngine],
  ]);

describe('@nsym/kit-action-gate (standalone isolation & grants@1 contract)', () => {
  for (const tc of buildGrantsContractCases(async () => {
    const h = await bootKitInIsolation(actionGateKit, { level: 'execute', engineDefinitions: engines() });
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
    const h = await bootKitInIsolation(actionGateKit, { level: 'execute', engineDefinitions: engines() });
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
    const h = await bootKitInIsolation(actionGateKit, { level: 'commit', engineDefinitions: engines() });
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
      const spent = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, pay);
      assert.equal(spent.decision, 'require_approval');
      assert.equal(spent.code, 'GRANT_EXPIRED');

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
  it('contract review #5: a standing seal never authorizes a commit, and its issue and revoke are on the log', async () => {
    const h = await bootKitInIsolation(actionGateKit, {
      level: 'execute',
      engineDefinitions: engines(),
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

      await grants.revokeStandingSeal(op, seal.id);
      const changes = (await h.store.readEvents({ tenantId: 'tenant-a' }))
        .filter((e) => e.type === EVENT_STANDING_SEAL_CHANGED)
        .map((e) => [(e.payload as { sealId: string }).sealId, (e.payload as { action: string }).action]);
      assert.deepEqual(changes, [
        [seal.id, 'issued'],
        [seal.id, 'revoked'],
      ]);
    } finally {
      await h.stop();
    }
  });
});
