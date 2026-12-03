import { ARTIFACTS_CONTRACT } from '@neusym/contract-artifacts';
import { CONVERGENCE_CONTRACT, CONVERGENCE_EVENTS, CONVERGENCE_PORT } from '@neusym/contract-convergence';
import { EXECUTOR_POINTS } from '@neusym/contract-executor';
import { NOTIFIER_CONTRACT } from '@neusym/contract-notifier';
import { REDACTOR_CONTRACT } from '@neusym/contract-redactor';
import { TASKS_CONTRACT, TASKS_EVENTS } from '@neusym/contract-tasks';
import { TOOLS_CONTRACT, TOOLS_EVENTS } from '@neusym/contract-tools';
import { WORKING_STATE_CONTRACT } from '@neusym/contract-working-state';
import type { KitDefinition } from '@neusym/sdk';
import { CONVERGENCE_KIT } from './constants.js';
import { createConvergenceEvents } from './events.js';
import { createConvergenceExtensions } from './extensions.js';
import { createConvergencePort } from './port.js';
import type { ConvergenceRuntime } from './types.js';

export { CONVERGENCE_KIT } from './constants.js';

export const convergenceKit: KitDefinition = {
  manifest: CONVERGENCE_KIT,
  contracts: {
    ports: [
      CONVERGENCE_CONTRACT,
      TASKS_CONTRACT,
      ARTIFACTS_CONTRACT,
      REDACTOR_CONTRACT,
      NOTIFIER_CONTRACT,
      WORKING_STATE_CONTRACT,
      TOOLS_CONTRACT,
    ],
    points: [...EXECUTOR_POINTS],
    events: [...CONVERGENCE_EVENTS, ...TASKS_EVENTS, ...TOOLS_EVENTS],
  },
  create(handles, config) {
    const maxSameSawRepeats = Math.min(20, Math.max(2, (config.maxSameSawRepeats as number | undefined) ?? 2));
    const maxDeadEnds = Math.min(50, Math.max(1, (config.maxDeadEnds as number | undefined) ?? 12));
    const maxSawChars = Math.min(4000, Math.max(64, (config.maxSawChars as number | undefined) ?? 1000));
    const autoTrackTaskFailures = config.autoTrackTaskFailures === true;
    const autoTrackToolFailures = config.autoTrackToolFailures === true;

    const rt: ConvergenceRuntime = {
      handles,
      maxSameSawRepeats,
      maxDeadEnds,
      maxSawChars,
      autoTrackTaskFailures,
      autoTrackToolFailures,
    };
    const convergencePort = createConvergencePort(rt);

    return {
      ports: {
        [CONVERGENCE_PORT]: convergencePort,
      },
      ...createConvergenceExtensions(rt, convergencePort),
      events: createConvergenceEvents(rt, convergencePort),
    };
  },
};

export function createConvergenceKit(): KitDefinition {
  return convergenceKit;
}

export default convergenceKit;
