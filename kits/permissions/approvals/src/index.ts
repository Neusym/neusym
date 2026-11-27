import { APPROVALS_CONTRACT, APPROVALS_EVENTS, APPROVALS_PORT } from '@nsym/contract-approvals';
import { DIAGNOSTICS_CONTRACT } from '@nsym/contract-diagnostics';
import { GOALS_CONTRACT, GOALS_EVENTS } from '@nsym/contract-goals';
import { GRANTS_CONTRACT } from '@nsym/contract-grants';
import { NOTIFIER_CONTRACT } from '@nsym/contract-notifier';
import { SCHEDULER_CONTRACT } from '@nsym/contract-scheduler';
import { SECRETS_CONTRACT } from '@nsym/contract-secrets';
import { TASKS_EVENTS } from '@nsym/contract-tasks';
import { TOOLS_POINTS } from '@nsym/contract-tools';
import type { KitDefinition } from '@nsym/sdk';
import { APPROVALS_KIT } from './constants.js';
import { createApprovalsEvents } from './events.js';
import { createApprovalsGuards } from './guards.js';
import {
  classifyAudienceWriteRule,
  DEFAULT_APPROVAL_EXPIRY_MS,
  DEFAULT_APPROVAL_REMINDER_MS,
  evaluateApprovalTtl,
  type ApprovalTtlOptions,
  type ApprovalTtlState,
  type AudienceTargetDescriptor,
} from './lifecycle.js';
import { createApprovalsPort } from './port.js';
import type { ApprovalsRuntime } from './types.js';

export { APPROVAL_EXPIRY_TIMER_PREFIX, APPROVALS_KIT } from './constants.js';

export {
  classifyAudienceWriteRule,
  DEFAULT_APPROVAL_EXPIRY_MS,
  DEFAULT_APPROVAL_REMINDER_MS,
  evaluateApprovalTtl,
  type ApprovalTtlOptions,
  type ApprovalTtlState,
  type AudienceTargetDescriptor,
};

export const approvalsKit: KitDefinition = {
  manifest: APPROVALS_KIT,
  contracts: {
    ports: [
      APPROVALS_CONTRACT,
      GRANTS_CONTRACT,
      GOALS_CONTRACT,
      NOTIFIER_CONTRACT,
      DIAGNOSTICS_CONTRACT,
      SCHEDULER_CONTRACT,
      SECRETS_CONTRACT,
    ],
    points: [...TOOLS_POINTS],
    events: [...APPROVALS_EVENTS, ...GOALS_EVENTS, ...TASKS_EVENTS],
  },
  create(handles, config) {
    const allowSelfApprove = config.allowSelfApprove as boolean;
    const expireAfterMs = config.expireAfterMs as number;

    const rt: ApprovalsRuntime = {
      handles,
      allowSelfApprove,
      expireAfterMs,
    };
    const approvalsPort = createApprovalsPort(rt);

    return {
      ports: {
        [APPROVALS_PORT]: approvalsPort,
      },
      guards: createApprovalsGuards(rt),
      events: createApprovalsEvents(rt, approvalsPort),
    };
  },
};

export function createApprovalsKit(): KitDefinition {
  return approvalsKit;
}

export default approvalsKit;
