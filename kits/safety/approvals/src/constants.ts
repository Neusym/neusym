import type { ApprovalStatus } from '@neusym/contract-approvals';
import type { KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const APPROVALS_KIT: KitManifest = kitJson as KitManifest;

export const APPROVALS_COLLECTION = 'approvals' as const;
/** Each decision rule's count of decisions per day (UTC), shared by every process on the store. */
export const APPROVAL_RULE_COUNTS_COLLECTION = 'approval_rule_counts' as const;
/** The id of the scheduler@1 timer that expires an approval: this prefix plus the approval id. */
export const APPROVAL_EXPIRY_TIMER_PREFIX = 'approval-expiry:';
export const APPROVAL_ESCALATE_TIMER_PREFIX = 'approval-escalate:';
export const DEFAULT_POLICY_VERSION = 'approval-v1';

/**
 * Every approval status (a missing or extra key fails to compile), so a lookup by goal or by task
 * alone is answered from the `by_goal_status` / `by_task_status` index once per status instead of
 * scanning the tenant's approvals.
 */
const STATUS_KEYS: Readonly<Record<ApprovalStatus, true>> = {
  pending: true,
  approved: true,
  rejected: true,
  stale: true,
  expired: true,
};
export const APPROVAL_STATUSES = Object.keys(STATUS_KEYS) as readonly ApprovalStatus[];
