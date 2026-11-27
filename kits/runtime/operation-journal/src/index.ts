import { OPERATIONS_CONTRACT, OPERATIONS_EVENTS, OPERATIONS_PORT } from '@nsym/contract-operations';
import { SECRETS_CONTRACT } from '@nsym/contract-secrets';
import { TASKS_POINTS } from '@nsym/contract-tasks';
import { TOOLS_CONTRACT, TOOLS_POINTS } from '@nsym/contract-tools';
import type { KitDefinition } from '@nsym/sdk';
import { OPERATION_JOURNAL_KIT } from './constants.js';
import { createOperationJournalGuards } from './guards.js';
import { createOperationJournalIntercepts } from './intercepts.js';
import { createOperationsPort } from './port.js';
import type { OperationJournalRuntime } from './types.js';

export { OPERATION_JOURNAL_KIT } from './constants.js';

export const operationJournalKit: KitDefinition = {
  manifest: OPERATION_JOURNAL_KIT,
  contracts: {
    ports: [OPERATIONS_CONTRACT, SECRETS_CONTRACT, TOOLS_CONTRACT],
    points: [...TASKS_POINTS, ...TOOLS_POINTS],
    events: [...OPERATIONS_EVENTS],
  },
  create(handles) {
    const rt: OperationJournalRuntime = {
      handles,
    };
    const operationsPort = createOperationsPort(rt);

    return {
      ports: {
        [OPERATIONS_PORT]: operationsPort,
      },
      guards: createOperationJournalGuards(rt),
      intercepts: createOperationJournalIntercepts(rt),
    };
  },
};

export function createOperationJournalKit(): KitDefinition {
  return operationJournalKit;
}

export default operationJournalKit;
