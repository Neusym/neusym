import { APPROVALS_CONTRACT } from '@neusym/contract-approvals';
import { EXECUTOR_POINTS } from '@neusym/contract-executor';
import { RELEASES_CONTRACT } from '@neusym/contract-releases';
import { INTAKE_POINTS } from '@neusym/contract-intake';
import {
  RULES_CONTRACT,
  RULES_EVENTS,
  RULES_PORT,
  type DeclarativeRule,
  type DeclarativeRuleCondition,
  type DeclarativeRuleTable,
} from '@neusym/contract-rules';
import { TASKS_CONTRACT, TASKS_POINTS } from '@neusym/contract-tasks';
import { TOOLS_POINTS } from '@neusym/contract-tools';
import type { KitDefinition } from '@neusym/sdk';
import { createRulesCollectors } from './collectors.js';
import { RULES_KIT } from './constants.js';
import { createRulesGuards } from './guards.js';
import { createRulesPort } from './port.js';
import type { RulesRuntime } from './types.js';
import { validateCondition } from './validation.js';

export { RULES_KIT } from './constants.js';

export type { DeclarativeRule, DeclarativeRuleCondition, DeclarativeRuleTable };

export const rulesKit: KitDefinition = {
  manifest: RULES_KIT,
  contracts: {
    ports: [RULES_CONTRACT, APPROVALS_CONTRACT, RELEASES_CONTRACT, TASKS_CONTRACT],
    points: [...INTAKE_POINTS, ...TASKS_POINTS, ...TOOLS_POINTS, ...EXECUTOR_POINTS],
    events: RULES_EVENTS,
  },
  create(handles, config) {
    const staticTables = (config.tables ?? []) as readonly DeclarativeRuleTable[];
    for (const table of staticTables) {
      for (const rule of table.rules) {
        validateCondition(rule.when, `rules.${table.id}.${rule.id}.when`, rule.point);
      }
    }

    // Per-trace shadow evaluation overrides (consulted ONLY when ctx.mode === 'shadow').
    const shadowOverrides = new Map<string, string>();

    const rt: RulesRuntime = {
      handles,
      staticTables,
      shadowOverrides,
    };
    const port = createRulesPort(rt);

    return {
      ports: { [RULES_PORT]: port },
      guards: createRulesGuards(rt),
      collectors: createRulesCollectors(rt),
    };
  },
};

export function createRulesKit(): KitDefinition {
  return rulesKit;
}

export default rulesKit;
