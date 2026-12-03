import {
  APPROVALS_CONTRACT,
  APPROVALS_EVENTS,
  APPROVALS_PORT,
  type ApprovalEscalationStep,
} from '@neusym/contract-approvals';
import { DIAGNOSTICS_CONTRACT } from '@neusym/contract-diagnostics';
import { GOALS_CONTRACT, GOALS_EVENTS } from '@neusym/contract-goals';
import { GRANTS_CONTRACT } from '@neusym/contract-grants';
import { NOTIFIER_CONTRACT } from '@neusym/contract-notifier';
import { SCHEDULER_CONTRACT } from '@neusym/contract-scheduler';
import { SCOPES_CONTRACT } from '@neusym/contract-scopes';
import { REDACTOR_CONTRACT } from '@neusym/contract-redactor';
import { TASKS_EVENTS } from '@neusym/contract-tasks';
import { TOOLS_POINTS } from '@neusym/contract-tools';
import type { KitDefinition } from '@neusym/sdk';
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
      SCOPES_CONTRACT,
      REDACTOR_CONTRACT,
    ],
    points: [...TOOLS_POINTS],
    events: [...APPROVALS_EVENTS, ...GOALS_EVENTS, ...TASKS_EVENTS],
  },
  create(handles, config) {
    const allowSelfApprove = config.allowSelfApprove as boolean;
    const expireAfterMs = config.expireAfterMs as number;
    const defaultRequiredApprovers = Math.min(
      5,
      Math.max(1, Math.floor((config.defaultRequiredApprovers as number | undefined) ?? 1))
    );
    const defaultAllowedApproverRoles = Array.isArray(config.defaultAllowedApproverRoles)
      ? (config.defaultAllowedApproverRoles as readonly string[]).map((r) => r.trim()).filter(Boolean)
      : [];
    const rawRolesMap = config.approverRolesByActor as Record<string, unknown> | undefined;
    const approverRolesByActor: Record<string, readonly string[]> = {};
    if (rawRolesMap && typeof rawRolesMap === 'object' && !Array.isArray(rawRolesMap)) {
      for (const [actor, roles] of Object.entries(rawRolesMap)) {
        if (Array.isArray(roles)) {
          approverRolesByActor[actor] = roles
            .filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
            .map((r) => r.trim());
        }
      }
    }
    const defaultEscalationSteps = Array.isArray(config.escalationSteps)
      ? (config.escalationSteps as readonly ApprovalEscalationStep[])
      : [];

    const rt: ApprovalsRuntime = {
      handles,
      allowSelfApprove,
      expireAfterMs,
      defaultRequiredApprovers,
      defaultAllowedApproverRoles,
      approverRolesByActor,
      defaultEscalationSteps,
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
