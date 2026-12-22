import type { ApprovalEscalationStep } from '@neusym/contract-approvals';
import type { RuntimeHandles, WriteOp } from '@neusym/sdk';

/**
 * A rule in the workspace's config (`decisionRules`) that approves named requests without a
 * person: matched by tool, the goal's labels, and an approved review of the same call, at most
 * `maxPerDay` times a day across every process on the store.
 */
export interface ApprovalDecisionRule {
  readonly id: string;
  /** Exact tool names, or `prefix.*`. */
  readonly toolNames: readonly string[];
  /** Labels the request's goal must hold, every one. */
  readonly goalLabels?: Readonly<Record<string, string>>;
  readonly requireApprovedReview?: boolean;
  /**
   * Codes of the checks whose escalations it may also decide (`UNDO_TIER_NO_UNDO`). Without them it
   * leaves a request another check sent to a person for that person.
   */
  readonly escalations?: readonly string[];
  readonly maxPerDay?: number;
}

/** A decision rule deciding a request: its id, and the count it raises in the decision's commit. */
export interface ApprovalRuleDecider {
  readonly ruleId: string;
  readonly countWrite?: WriteOp;
}

export interface ApprovalsRuntime {
  readonly handles: RuntimeHandles;
  readonly allowSelfApprove: boolean;
  readonly expireAfterMs: number;
  readonly defaultRequiredApprovers: number;
  readonly defaultAllowedApproverRoles: readonly string[];
  readonly approverRolesByActor: Readonly<Record<string, readonly string[]>>;
  readonly defaultEscalationSteps: readonly ApprovalEscalationStep[];
  readonly decisionRules: readonly ApprovalDecisionRule[];
}
