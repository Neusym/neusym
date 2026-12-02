import type { RulesPort } from '@neusym/contract-rules';
import { shadowKey } from './helpers.js';
import {
  deactivateRuleTable,
  getActiveRuleTable,
  getRuleTable,
  listActiveRuleTables,
  listRuleTables,
  registerRuleTable,
  setActiveRuleTable,
} from './store.js';
import type { RulesRuntime } from './types.js';

export function createRulesPort(rt: RulesRuntime): RulesPort {
  const { shadowOverrides } = rt;
  const port: RulesPort = {
    registerRuleTable: (ctx, input) => registerRuleTable(rt, ctx, input),
    getRuleTable: (ctx, ruleTableVersionId) => getRuleTable(rt, ctx, ruleTableVersionId),
    listRuleTables: (ctx, name) => listRuleTables(rt, ctx, name),
    setActiveRuleTable: (ctx, input) => setActiveRuleTable(rt, ctx, input),
    getActiveRuleTable: (ctx, name) => getActiveRuleTable(rt, ctx, name),
    listActiveRuleTables: (ctx) => listActiveRuleTables(rt, ctx),
    deactivateRuleTable: (ctx, name) => deactivateRuleTable(rt, ctx, name),
    async setShadowRuleTableOverride(ctx, ruleTableVersionId) {
      const key = shadowKey(ctx);
      if (ruleTableVersionId === undefined) {
        shadowOverrides.delete(key);
      } else {
        shadowOverrides.set(key, ruleTableVersionId);
      }
    },
  };
  return port;
}
