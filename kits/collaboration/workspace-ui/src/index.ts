import { APPROVALS_CONTRACT } from '@nsym/contract-approvals';
import { ARTIFACTS_CONTRACT } from '@nsym/contract-artifacts';
import { AUDIT_CONTRACT } from '@nsym/contract-audit';
import { BLACKBOARD_CONTRACT } from '@nsym/contract-blackboard';
import { DELEGATION_CONTRACT } from '@nsym/contract-delegation';
import { DIAGNOSTICS_CONTRACT } from '@nsym/contract-diagnostics';
import { GOALS_CONTRACT } from '@nsym/contract-goals';
import { OPERATIONS_CONTRACT } from '@nsym/contract-operations';
import { PROPOSALS_CONTRACT } from '@nsym/contract-proposals';
import { RELEASES_CONTRACT } from '@nsym/contract-releases';
import { TASKS_CONTRACT, TASKS_EVENTS } from '@nsym/contract-tasks';
import { TELEMETRY_CONTRACT } from '@nsym/contract-telemetry';
import { WORKSPACE_UI_CONTRACT, WORKSPACE_UI_PORT } from '@nsym/contract-workspace-ui';
import type { KitDefinition } from '@nsym/sdk';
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
