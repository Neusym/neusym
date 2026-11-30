import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { POINT_TRIGGER_ADMIT } from '@neusym/contract-intake';
import { RULES_PORT, type DeclarativeRule, type RulesPort } from '@neusym/contract-rules';
import { POINT_TASK_COMPLETE } from '@neusym/contract-tasks';
import { POINT_ACTION_AUTHORIZE } from '@neusym/contract-tools';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryStoreDriver from '@neusym/driver-store-memory';
import type { DriverDefinition } from '@neusym/sdk';
import { bootKitInIsolation } from '@neusym/testkit';
import rulesKit from '../src/index.js';

const drivers = (): Map<string, DriverDefinition> =>
  new Map<string, DriverDefinition>([
    ['store', memoryStoreDriver],
    ['bus', inprocBusDriver],
  ]);

const rule = (point: string, when: Record<string, unknown>): DeclarativeRule =>
  ({ id: 'r1', point, decision: 'deny', code: 'RULE_X', reason: 'Because.', when }) as unknown as DeclarativeRule;

describe('@neusym/kit-rules condition keys per point', () => {
  it('refuses a registered rule whose condition names a key its point never checks', async () => {
    const h = await bootKitInIsolation(rulesKit, { level: 'review', driverDefinitions: drivers() });
    try {
      const rules = h.kernel.requirePort<RulesPort>(RULES_PORT);
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'op' });
      const register = (r: DeclarativeRule) => rules.registerRuleTable(ctx, { name: 'tbl', domain: 'd', rules: [r] });
      const refused = (err: unknown) => (err as { code?: unknown }).code === 'INVALID_RULE_TABLE' && /point/.test(String((err as Error).message));

      // A completion deny "for one tool" would deny every completion.
      await assert.rejects(register(rule(POINT_TASK_COMPLETE, { toolName: 'db.drop' })), refused);
      // `not: { source }` on an action rule would never match, silently disabling the deny.
      await assert.rejects(register(rule(POINT_ACTION_AUTHORIZE, { toolName: 'db.drop', not: { source: 'cron' } })), refused);
      await assert.rejects(register(rule(POINT_TRIGGER_ADMIT, { any: [{ outputIncludes: 'x' }] })), refused);

      // Keys every point checks, and each point's own keys, are accepted.
      await register(rule(POINT_TASK_COMPLETE, { actorIn: ['a'], all: [{ outputMissing: 'disclaimer' }] }));
      await register(rule(POINT_ACTION_AUTHORIZE, { goalId: 'g', argGt: { amount: 10 } }));
      await register(rule(POINT_TRIGGER_ADMIT, { source: 'webhook', not: { promptIncludes: 'ok' } }));
    } finally {
      await h.stop();
    }
  });

  it('refuses a configured table with such a rule at boot', async () => {
    await assert.rejects(
      bootKitInIsolation(rulesKit, {
        level: 'review',
        driverDefinitions: drivers(),
        kitConfig: { tables: [{ id: 'cfg', domain: 'd', rules: [rule(POINT_TASK_COMPLETE, { toolName: 'db.drop' })] }] },
      }),
      /point/
    );
  });
});
