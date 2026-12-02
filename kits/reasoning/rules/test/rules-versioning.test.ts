import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildRulesContractCases,
  EVENT_RULES_CHANGED,
  RULES_PORT,
  type RulesChangedPayload,
  type RulesPort,
} from '@neusym/contract-rules';
import { POINT_ACTION_AUTHORIZE } from '@neusym/contract-tools';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryStoreDriver from '@neusym/driver-store-memory';
import type { DriverDefinition } from '@neusym/sdk';
import { bootKitInIsolation } from '@neusym/testkit';
import rulesKit from '../src/index.js';

function makeDrivers(): Map<string, DriverDefinition> {
  return new Map<string, DriverDefinition>([
    ['store', memoryStoreDriver],
    ['bus', inprocBusDriver],
  ]);
}

describe('@neusym/kit-rules versioning and shadow overrides (R1-5D)', () => {
  for (const c of buildRulesContractCases(async () => {
    const h = await bootKitInIsolation(rulesKit, { driverDefinitions: makeDrivers() });
    return {
      rules: h.kernel.requirePort<RulesPort>(RULES_PORT),
      ctx: h.kernel.createContext({ tenantId: 't1', actorId: 'op' }),
      otherTenantCtx: h.kernel.createContext({ tenantId: 't2', actorId: 'op' }),
      cleanup: () => h.stop(),
    };
  })) {
    it(c.name, () => c.run());
  }

  it('evaluates active stored rule tables in guards and scopes shadow overrides strictly to shadow mode', async () => {
    const h = await bootKitInIsolation(rulesKit, { driverDefinitions: makeDrivers() });
    try {
      const rules = h.kernel.requirePort<RulesPort>(RULES_PORT);
      const liveCtx = h.kernel.createContext({ tenantId: 't1', traceId: 'tr-live', mode: 'live' });
      const shadowCtx = h.kernel.createContext({ tenantId: 't1', traceId: 'tr-shadow', mode: 'shadow' });

      const v1 = await rules.registerRuleTable(liveCtx, {
        name: 'wire-policy',
        domain: 'finance',
        rules: [
          {
            id: 'cap-10k',
            point: POINT_ACTION_AUTHORIZE,
            decision: 'deny',
            code: 'WIRE_OVER_10K',
            reason: 'Wires over 10k denied.',
            when: { toolName: 'send_wire', argGt: { amount: 10_000 } },
          },
        ],
      });
      await rules.setActiveRuleTable(liveCtx, { ruleTableVersionId: v1.id });

      const v2 = await rules.registerRuleTable(liveCtx, {
        name: 'wire-policy',
        domain: 'finance',
        rules: [
          {
            id: 'cap-1k',
            point: POINT_ACTION_AUTHORIZE,
            decision: 'deny',
            code: 'WIRE_OVER_1K',
            reason: 'Wires over 1k denied.',
            when: { toolName: 'send_wire', argGt: { amount: 1_000 } },
          },
        ],
      });

      await rules.setShadowRuleTableOverride!(shadowCtx, v2.id);

      const proposal = { toolName: 'send_wire', effect: 'read' as const, args: { amount: 2_500 } };
      const liveDecision = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, liveCtx, proposal);
      const shadowDecision = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, shadowCtx, proposal);
      assert.equal(liveDecision.decision, 'allow');
      assert.equal(shadowDecision.decision, 'deny');
      assert.equal(shadowDecision.code, 'WIRE_OVER_1K');

      // Activating v2 enforces it live; rolling back to v1 restores allow for 2500.
      await rules.setActiveRuleTable(liveCtx, { ruleTableVersionId: v2.id });
      assert.equal((await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, liveCtx, proposal)).decision, 'deny');
      await rules.setActiveRuleTable(liveCtx, { ruleTableVersionId: v1.id });
      assert.equal((await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, liveCtx, proposal)).decision, 'allow');

      // Switching the table off stops enforcing it, says so on the bus, and is idempotent.
      await rules.setActiveRuleTable(liveCtx, { ruleTableVersionId: v2.id });
      const removed = await rules.deactivateRuleTable!(liveCtx, 'wire-policy');
      assert.equal(removed?.ruleTableVersionId, v2.id);
      assert.equal(await rules.getActiveRuleTable(liveCtx, 'wire-policy'), undefined);
      assert.equal((await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, liveCtx, proposal)).decision, 'allow');
      assert.equal(await rules.deactivateRuleTable!(liveCtx, 'wire-policy'), undefined);
      const changes = (await h.kernel.readEvents('t1', { types: [EVENT_RULES_CHANGED] })).map(
        (e) => e.payload as RulesChangedPayload
      );
      assert.deepEqual(
        changes.filter((c) => c.action === 'deactivated').map((c) => [c.tableId, c.domain, c.version]),
        [[v2.id, 'finance', 2]]
      );
    } finally {
      await h.stop();
    }
  });
});
