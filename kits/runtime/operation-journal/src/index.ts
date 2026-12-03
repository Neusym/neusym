import { NOTIFIER_CONTRACT } from '@neusym/contract-notifier';
import { OPERATIONS_CONTRACT, OPERATIONS_EVENTS, OPERATIONS_PORT } from '@neusym/contract-operations';
import { SCHEDULER_CONTRACT } from '@neusym/contract-scheduler';
import { REDACTOR_CONTRACT } from '@neusym/contract-redactor';
import { TASKS_EVENTS, TASKS_POINTS } from '@neusym/contract-tasks';
import { TOOLS_CONTRACT, TOOLS_POINTS } from '@neusym/contract-tools';
import { STORE_SLOT_PORT, type KitDefinition } from '@neusym/sdk';
import { OPERATION_JOURNAL_KIT } from './constants.js';
import { createOperationJournalEvents } from './events.js';
import { createOperationJournalGuards } from './guards.js';
import { createOperationJournalIntercepts } from './intercepts.js';
import { createOperationsPort } from './port.js';
import type { OperationJournalRuntime } from './types.js';

export { OPERATION_JOURNAL_KIT } from './constants.js';

export const operationJournalKit: KitDefinition = {
  manifest: OPERATION_JOURNAL_KIT,
  contracts: {
    ports: [OPERATIONS_CONTRACT, REDACTOR_CONTRACT, TOOLS_CONTRACT, NOTIFIER_CONTRACT, SCHEDULER_CONTRACT],
    points: [...TASKS_POINTS, ...TOOLS_POINTS],
    events: [...OPERATIONS_EVENTS, ...TASKS_EVENTS],
  },
  create(handles, config) {
    const probeBaseDelayMs = typeof config.probeBaseDelayMs === 'number' ? config.probeBaseDelayMs : 1000;
    const probeMaxDelayMs = Math.max(
      probeBaseDelayMs,
      typeof config.probeMaxDelayMs === 'number' ? config.probeMaxDelayMs : 60_000
    );
    const maxProbeAttempts = typeof config.maxProbeAttempts === 'number' ? config.maxProbeAttempts : 5;
    const preparedStaleMs = typeof config.preparedStaleMs === 'number' ? config.preparedStaleMs : 900_000;

    // A journal on a store that forgets on restart cannot keep a write from running twice.
    if (config.requireDurableStore === true) {
      const store = handles.deployment.drivers.find((d) => d.port === STORE_SLOT_PORT);
      if (store?.capabilities?.includes('durable') !== true) {
        throw Object.assign(
          new Error(
            `operation-journal: requireDurableStore is set, but the store driver${store ? ` "${store.id}"` : ''} is not durable: bind a durable ${STORE_SLOT_PORT} (sqlite, postgres).`
          ),
          { code: 'DURABLE_STORE_REQUIRED' }
        );
      }
    }

    const rt: OperationJournalRuntime = {
      handles,
      probeBaseDelayMs,
      probeMaxDelayMs,
      maxProbeAttempts,
      preparedStaleMs,
      requireBusinessOpKeyOnWrite: config.requireBusinessOpKeyOnWrite === true,
    };
    const operationsPort = createOperationsPort(rt);

    return {
      ports: {
        [OPERATIONS_PORT]: operationsPort,
      },
      guards: createOperationJournalGuards(rt),
      intercepts: createOperationJournalIntercepts(rt),
      events: createOperationJournalEvents(rt),
    };
  },
};

export function createOperationJournalKit(): KitDefinition {
  return operationJournalKit;
}

export default operationJournalKit;
