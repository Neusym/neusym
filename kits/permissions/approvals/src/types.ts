import type { ApprovalEscalationStep } from '@nsym/contract-approvals';
import type { RuntimeHandles } from '@nsym/sdk';

export interface ApprovalsRuntime {
  readonly handles: RuntimeHandles;
  readonly allowSelfApprove: boolean;
  readonly expireAfterMs: number;
  readonly defaultRequiredApprovers: number;
  readonly defaultAllowedApproverRoles: readonly string[];
  readonly approverRolesByActor: Readonly<Record<string, readonly string[]>>;
  readonly defaultEscalationSteps: readonly ApprovalEscalationStep[];
}
