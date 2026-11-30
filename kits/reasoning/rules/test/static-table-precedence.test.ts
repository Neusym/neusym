import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { RULES_PORT, type RulesPort } from '@neusym/contract-rules';
import { POINT_ACTION_AUTHORIZE } from '@neusym/contract-tools';
import inprocBusEngine from '@neusym/engine-bus-inproc';
import memoryStoreEngine from '@neusym/engine-store-memory';
import type { EngineDefinition } from '@neusym/sdk';
import { bootKitInIsolation } from '@neusym/testkit';
import rulesKit from '../src/index.js';

const engines = (): Map<string, EngineDefinition> =>
  new Map<string, EngineDefinition>([
    ['store', memoryStoreEngine],
    ['bus', inprocBusEngine],
  ]);

const denyDrop = {
  id: 'no-drop',
  point: POINT_ACTION_AUTHORIZE,
  decision: 'deny' as const,
  code: 'NO_DROP',
  reason: 'Dropping tables is denied.',
  when: { toolName: 'db.drop' },
};

describe('@neusym/kit-rules workspace tables', () => {
  it('keeps a workspace-configured table in force when a stored table of the same name is activated', async () => {
    const h = await bootKitInIsolation(rulesKit, {
      engineDefinitions: engines(),
      kitConfig: { tables: [{ id: 'guardrails', domain: 'ops', rules: [denyDrop] }] },
    });
    try {
      const rules = h.kernel.requirePort<RulesPort>(RULES_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1', traceId: 'tr-1', mode: 'live', actorId: 'op' });
      const proposal = { toolName: 'db.drop', effect: 'read' as const, args: {} };
      assert.equal((await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, proposal)).decision, 'deny');

      // An operator registers and activates an empty table under the workspace table's name.
      const v1 = await rules.registerRuleTable(ctx, { name: 'guardrails', domain: 'ops', rules: [] });
      await rules.setActiveRuleTable(ctx, { ruleTableVersionId: v1.id });
      const after = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, proposal);
      assert.equal(after.decision, 'deny');
      assert.equal(after.code, 'NO_DROP');

      // A stored table still adds its own rules on top.
      const v2 = await rules.registerRuleTable(ctx, {
        name: 'guardrails',
        domain: 'ops',
        rules: [{ ...denyDrop, id: 'no-truncate', code: 'NO_TRUNCATE', when: { toolName: 'db.truncate' } }],
      });
      await rules.setActiveRuleTable(ctx, { ruleTableVersionId: v2.id });
      const truncate = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, { ...proposal, toolName: 'db.truncate' });
      assert.equal(truncate.code, 'NO_TRUNCATE');
      assert.equal((await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, proposal)).code, 'NO_DROP');
    } finally {
      await h.stop();
    }
  });
});
