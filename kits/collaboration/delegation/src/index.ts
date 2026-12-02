import { BUDGET_CONTRACT, BUDGET_PORT, type BudgetPort } from '@neusym/contract-budget';
import { DELEGATION_CONTRACT, DELEGATION_EVENTS, DELEGATION_POINTS, DELEGATION_PORT } from '@neusym/contract-delegation';
import { SCHEDULER_CONTRACT, SCHEDULER_PORT, type SchedulerPort } from '@neusym/contract-scheduler';
import { TASKS_CONTRACT, TASKS_EVENTS, TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { TOOLS_CONTRACT, TOOLS_POINTS } from '@neusym/contract-tools';
import type { KitDefinition } from '@neusym/sdk';
import { DELEGATION_KIT } from './constants.js';
import { createDelegationEvents } from './events.js';
import { registerExtractorTools } from './extractors.js';
import { createDelegationGuards } from './guards.js';
import { parseExtractors } from './helpers.js';
import { createDelegationPort } from './port.js';
import { registerDelegationTools } from './tools.js';
import type { DelegationRuntime } from './types.js';

export { DELEGATION_KIT } from './constants.js';

export const delegationKit: KitDefinition = {
  manifest: DELEGATION_KIT,
  contracts: {
    ports: [DELEGATION_CONTRACT, TASKS_CONTRACT, BUDGET_CONTRACT, TOOLS_CONTRACT, SCHEDULER_CONTRACT],
    points: [...DELEGATION_POINTS, ...TOOLS_POINTS],
    events: [...TASKS_EVENTS, ...DELEGATION_EVENTS],
  },
  create(handles, config) {
    const tasks = handles.requirePort<TasksPort>(TASKS_PORT);
    handles.requirePort<BudgetPort>(BUDGET_PORT);
    const maxDepth = typeof config.maxDepth === 'number' ? config.maxDepth : 2;
    const maxBatchSize = typeof config.maxBatchSize === 'number' ? config.maxBatchSize : 8;
    const defaultArbiterId =
      typeof config.defaultArbiterId === 'string' && config.defaultArbiterId.trim().length > 0
        ? config.defaultArbiterId.trim()
        : undefined;

    const defaultWaitTimeoutMs =
      typeof config.defaultWaitTimeoutMs === 'number' && Number.isInteger(config.defaultWaitTimeoutMs) && config.defaultWaitTimeoutMs >= 1
        ? config.defaultWaitTimeoutMs
        : undefined;

    const taintedProcedureInputRoles = new Set(
      Array.isArray(config.taintedProcedureInputRoles)
        ? config.taintedProcedureInputRoles.filter((r): r is string => typeof r === 'string' && r.length > 0)
        : []
    );

    const extractors = parseExtractors(config.extractors);

    const rt: DelegationRuntime = {
      handles,
      tasks,
      maxDepth,
      maxBatchSize,
      defaultArbiterId,
      defaultWaitTimeoutMs,
      taintedProcedureInputRoles,
      extractors,
    };
    const delegationPort = createDelegationPort(rt);

    return {
      ports: { [DELEGATION_PORT]: delegationPort },
      events: createDelegationEvents(rt),
      guards: createDelegationGuards(),
      start() {
        // A default deadline nothing can fire would refuse every wait: say so at boot instead.
        if (defaultWaitTimeoutMs !== undefined && !handles.getPort<SchedulerPort>(SCHEDULER_PORT)) {
          throw new Error(`delegation: defaultWaitTimeoutMs needs ${SCHEDULER_PORT}, which is not bound.`);
        }
        registerDelegationTools(rt, delegationPort);
        registerExtractorTools(rt, delegationPort);
      },
    };
  },
};

export function createDelegationKit(): KitDefinition {
  return delegationKit;
}

export default delegationKit;
