import { APPROVALS_CONTRACT } from '@neusym/contract-approvals';
import { ARTIFACTS_CONTRACT } from '@neusym/contract-artifacts';
import { AUDIT_CONTRACT } from '@neusym/contract-audit';
import { BLACKBOARD_CONTRACT } from '@neusym/contract-blackboard';
import { DELEGATION_CONTRACT } from '@neusym/contract-delegation';
import { DIAGNOSTICS_CONTRACT } from '@neusym/contract-diagnostics';
import { GOALS_CONTRACT } from '@neusym/contract-goals';
import { OPERATIONS_CONTRACT } from '@neusym/contract-operations';
import { PROPOSALS_CONTRACT } from '@neusym/contract-proposals';
import { RELEASES_CONTRACT } from '@neusym/contract-releases';
import { TASKS_CONTRACT, TASKS_EVENTS } from '@neusym/contract-tasks';
import { TELEMETRY_CONTRACT } from '@neusym/contract-telemetry';
import { WORKSPACE_UI_CONTRACT, WORKSPACE_UI_PORT } from '@neusym/contract-workspace-ui';
import type { KitDefinition } from '@neusym/sdk';
import { WORKSPACE_UI_KIT } from './constants.js';
import { createWorkspaceUiEvents } from './events.js';
import { createWorkspaceUiPort } from './port.js';
import type { WorkspaceUiRuntime } from './types.js';

export { WORKSPACE_UI_KIT } from './constants.js';

export const workspaceUiKit: KitDefinition = {
  manifest: WORKSPACE_UI_KIT,
  contracts: {
    ports: [
      WORKSPACE_UI_CONTRACT,
      TASKS_CONTRACT,
      GOALS_CONTRACT,
      APPROVALS_CONTRACT,
      OPERATIONS_CONTRACT,
      DIAGNOSTICS_CONTRACT,
      TELEMETRY_CONTRACT,
      PROPOSALS_CONTRACT,
      RELEASES_CONTRACT,
      AUDIT_CONTRACT,
      DELEGATION_CONTRACT,
      ARTIFACTS_CONTRACT,
      BLACKBOARD_CONTRACT,
    ],
    events: [...TASKS_EVENTS],
  },
  create(handles, config) {
    const maxActivityPerTask = config.maxActivityPerTask as number;

    const rt: WorkspaceUiRuntime = {
      handles,
      maxActivityPerTask,
    };
    const port = createWorkspaceUiPort(rt);

    return {
      ports: {
        [WORKSPACE_UI_PORT]: port,
      },
      events: createWorkspaceUiEvents(rt),
    };
  },
};

export function createWorkspaceUiKit(): KitDefinition {
  return workspaceUiKit;
}

export default workspaceUiKit;
