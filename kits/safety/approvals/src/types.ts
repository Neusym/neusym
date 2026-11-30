import type { ApprovalEscalationStep } from '@neusym/contract-approvals';
import type { RuntimeHandles } from '@neusym/sdk';

export interface ApprovalsRuntime {
  readonly handles: RuntimeHandles;
  readonly allowSelfApprove: boolean;
  readonly expireAfterMs: number;
  readonly defaultRequiredApprovers: number;
  readonly defaultAllowedApproverRoles: readonly string[];
  readonly approverRolesByActor: Readonly<Record<string, readonly string[]>>;
  readonly defaultEscalationSteps: readonly ApprovalEscalationStep[];
}
