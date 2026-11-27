import { BUDGET_CONTRACT, BUDGET_PORT, type BudgetPort } from '@nsym/contract-budget';
import { DELEGATION_CONTRACT, DELEGATION_EVENTS, DELEGATION_POINTS, DELEGATION_PORT } from '@nsym/contract-delegation';
import { SCHEDULER_CONTRACT } from '@nsym/contract-scheduler';
import { TASKS_CONTRACT, TASKS_EVENTS, TASKS_PORT, type TasksPort } from '@nsym/contract-tasks';
import { TOOLS_CONTRACT } from '@nsym/contract-tools';
import type { KitDefinition } from '@nsym/sdk';
import { DELEGATION_KIT } from './constants.js';
import { createDelegationEvents } from './events.js';
import { createDelegationPort } from './port.js';
import { registerDelegationTools } from './tools.js';
import type { DelegationRuntime } from './types.js';

export { DELEGATION_KIT } from './constants.js';

export const delegationKit: KitDefinition = {
  manifest: DELEGATION_KIT,
  contracts: {
    ports: [DELEGATION_CONTRACT, TASKS_CONTRACT, BUDGET_CONTRACT, TOOLS_CONTRACT, SCHEDULER_CONTRACT],
    points: DELEGATION_POINTS,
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

    const rt: DelegationRuntime = {
      handles,
      tasks,
      maxDepth,
      maxBatchSize,
      defaultArbiterId,
    };
    const delegationPort = createDelegationPort(rt);

    return {
      ports: { [DELEGATION_PORT]: delegationPort },
      events: createDelegationEvents(rt),
      start() {
        return registerDelegationTools(rt, delegationPort);
      },
    };
  },
};

export function createDelegationKit(): KitDefinition {
  return delegationKit;
}

export default delegationKit;
