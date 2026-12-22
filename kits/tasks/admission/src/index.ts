import { ADMISSION_CONTRACT, ADMISSION_EVENTS, ADMISSION_PORT } from '@neusym/contract-admission';
import { BUDGET_CONTRACT, BUDGET_EVENTS } from '@neusym/contract-budget';
import { GOALS_CONTRACT, GOALS_EVENTS } from '@neusym/contract-goals';
import { PLANNER_CONTRACT, PLANNER_EVENTS } from '@neusym/contract-planner';
import { SCHEDULER_CONTRACT } from '@neusym/contract-scheduler';
import { TASKS_CONTRACT, TASKS_EVENTS } from '@neusym/contract-tasks';
import { TOOLS_CONTRACT } from '@neusym/contract-tools';
import type { KitDefinition } from '@neusym/sdk';
import { ADMISSION_KIT } from './constants.js';
import { createAdmissionEvents } from './events.js';
import { createAdmissionPort } from './port.js';
import { registerAdmissionTools } from './tools.js';
import type { AdmissionRuntime, GroupPolicy, SourcePolicy } from './types.js';

export { ADMISSION_KIT } from './constants.js';

export const admissionKit: KitDefinition = {
  manifest: ADMISSION_KIT,
  contracts: {
    ports: [ADMISSION_CONTRACT, TASKS_CONTRACT, GOALS_CONTRACT, PLANNER_CONTRACT, TOOLS_CONTRACT, SCHEDULER_CONTRACT, BUDGET_CONTRACT],
    events: [...ADMISSION_EVENTS, ...TASKS_EVENTS, ...GOALS_EVENTS, ...PLANNER_EVENTS, ...BUDGET_EVENTS],
  },
  create(handles, config) {
    const issueContext = handles.issueContext;
    if (!issueContext) {
      throw new Error('admission: the workspace must grant it contextIssuer, so started work runs for the actor that submitted it.');
    }
    const rt: AdmissionRuntime = {
      handles,
      maxActive: (config.maxActive as number | undefined) ?? 3,
      groups: (config.groups as Record<string, GroupPolicy> | undefined) ?? {},
      sources: (config.sources as Record<string, SourcePolicy> | undefined) ?? {},
      keepsPlaceWhenPaused: config.keepsPlaceWhenPaused === true,
      // A new event chain for each start: work started from the end of other work is not one hop
      // deeper than it, however long the queue runs.
      contextFor: (tenantId, actorId) => issueContext({ tenantId, ...(actorId !== undefined ? { actorId } : {}) }),
    };
    const port = createAdmissionPort(rt);
    return {
      ports: { [ADMISSION_PORT]: port },
      events: createAdmissionEvents(rt),
      start() {
        registerAdmissionTools(rt, port);
      },
    };
  },
};

export function createAdmissionKit(): KitDefinition {
  return admissionKit;
}

export default admissionKit;
