import { DIAGNOSTICS_CONTRACT, DIAGNOSTICS_EVENTS, DIAGNOSTICS_PORT } from '@nsym/contract-diagnostics';
import { PLATFORM_EVENTS } from '@nsym/contract-events';
import { EXECUTOR_EVENTS } from '@nsym/contract-executor';
import { INTAKE_EVENTS } from '@nsym/contract-intake';
import { SECRETS_CONTRACT } from '@nsym/contract-secrets';
import { TASKS_EVENTS } from '@nsym/contract-tasks';
import { TOOLS_EVENTS } from '@nsym/contract-tools';
import type { KitDefinition } from '@nsym/sdk';
import { DIAGNOSTICS_KIT } from './constants.js';
import { createDiagnosticsEvents } from './events.js';
import { createDiagnosticsPort } from './port.js';
import {
  buildRunReceipt,
  DEFAULT_RUN_BUDGET_USD,
  formatRunReceiptLine,
  type BuildRunReceiptOptions,
  type RunReceipt,
} from './receipt.js';
import type { DiagnosticsRuntime } from './types.js';

export { classifyRun } from './classification.js';
export { DIAGNOSTICS_KIT } from './constants.js';

export {
  buildRunReceipt,
  DEFAULT_RUN_BUDGET_USD,
  formatRunReceiptLine,
  type BuildRunReceiptOptions,
  type RunReceipt,
};

export const diagnosticsKit: KitDefinition = {
  manifest: DIAGNOSTICS_KIT,
  contracts: {
    ports: [DIAGNOSTICS_CONTRACT, SECRETS_CONTRACT],
    events: [...TASKS_EVENTS, ...EXECUTOR_EVENTS, ...TOOLS_EVENTS, ...INTAKE_EVENTS, ...PLATFORM_EVENTS, ...DIAGNOSTICS_EVENTS],
  },
  create(handles, config) {
    const maxListedRuns = config.maxListedRuns as number;
    const maxListedSessions = config.maxListedSessions as number;

    const rt: DiagnosticsRuntime = {
      handles,
      maxListedRuns,
      maxListedSessions,
    };
    const port = createDiagnosticsPort(rt);

    return {
      ports: { [DIAGNOSTICS_PORT]: port },
      events: createDiagnosticsEvents(rt),
    };
  },
};

export function createDiagnosticsKit(): KitDefinition {
  return diagnosticsKit;
}

export default diagnosticsKit;
