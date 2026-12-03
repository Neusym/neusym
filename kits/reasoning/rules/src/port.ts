import type { RulesPort } from '@neusym/contract-rules';
import { CODE_TRIAL_TARGET_NOT_FOUND } from '@neusym/contract-tasks';
import { bindShadowCandidate } from './shadow.js';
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
  const port: RulesPort = {
    registerRuleTable: (ctx, input) => registerRuleTable(rt, ctx, input),
    getRuleTable: (ctx, ruleTableVersionId) => getRuleTable(rt, ctx, ruleTableVersionId),
    listRuleTables: (ctx, name) => listRuleTables(rt, ctx, name),
    setActiveRuleTable: (ctx, input) => setActiveRuleTable(rt, ctx, input),
    getActiveRuleTable: (ctx, name) => getActiveRuleTable(rt, ctx, name),
    listActiveRuleTables: (ctx) => listActiveRuleTables(rt, ctx),
    deactivateRuleTable: (ctx, name) => deactivateRuleTable(rt, ctx, name),
    async setShadowRuleTableOverride(ctx, ruleTableVersionId) {
      const cand = ruleTableVersionId === undefined ? undefined : await getRuleTable(rt, ctx, ruleTableVersionId);
      // An unknown version would replay the active table under the candidate's name.
      if (ruleTableVersionId !== undefined && !cand) {
        throw Object.assign(new Error(`Shadow candidate rule_table "${ruleTableVersionId}" was not found.`), {
          code: CODE_TRIAL_TARGET_NOT_FOUND,
          retryable: false,
        });
      }
      await bindShadowCandidate(rt, ctx, cand);
    },
  };
  return port;
}
