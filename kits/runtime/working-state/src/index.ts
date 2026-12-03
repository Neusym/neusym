import { EXECUTOR_POINTS } from '@neusym/contract-executor';
import { REDACTOR_CONTRACT } from '@neusym/contract-redactor';
import { TASKS_CONTRACT, TASKS_EVENTS } from '@neusym/contract-tasks';
import { TOOLS_CONTRACT } from '@neusym/contract-tools';
import { WORKING_STATE_CONTRACT, WORKING_STATE_PORT } from '@neusym/contract-working-state';
import type { KitDefinition } from '@neusym/sdk';
import { createWorkingStateCollectors } from './collectors.js';
import { WORKING_STATE_KIT } from './constants.js';
import { createWorkingStateEvents } from './events.js';
import { createWorkingStatePort } from './port.js';
import { registerWorkingStateTools } from './tools.js';
import type { WorkingStateRuntime } from './types.js';

export { WORKING_STATE_KIT } from './constants.js';

export const workingStateKit: KitDefinition = {
  manifest: WORKING_STATE_KIT,
  contracts: {
    ports: [WORKING_STATE_CONTRACT, TASKS_CONTRACT, TOOLS_CONTRACT, REDACTOR_CONTRACT],
    points: [...EXECUTOR_POINTS],
    events: [...TASKS_EVENTS],
  },
  create(handles, config) {
    const maxEntries = Math.min(200, Math.max(1, (config.maxEntries as number | undefined) ?? 32));
    const maxCharsPerEntry = Math.min(2000, Math.max(32, (config.maxCharsPerEntry as number | undefined) ?? 300));
    const autoRecordTaskFailures = config.autoRecordTaskFailures !== false;

    const rt: WorkingStateRuntime = {
      handles,
      maxEntries,
      maxCharsPerEntry,
      autoRecordTaskFailures,
    };
    const workingStatePort = createWorkingStatePort(rt);

    return {
      ports: {
        [WORKING_STATE_PORT]: workingStatePort,
      },
      start() {
        return registerWorkingStateTools(rt, workingStatePort);
      },
      collectors: createWorkingStateCollectors(rt, workingStatePort),
      events: createWorkingStateEvents(rt, workingStatePort),
    };
  },
};

export function createWorkingStateKit(): KitDefinition {
  return workingStateKit;
}

export default workingStateKit;
