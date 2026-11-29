import type { KitManifest } from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const APPROVALS_KIT: KitManifest = kitJson as KitManifest;

export const APPROVALS_COLLECTION = 'approvals' as const;
/** The id of the scheduler@1 timer that expires an approval: this prefix plus the approval id. */
export const APPROVAL_EXPIRY_TIMER_PREFIX = 'approval-expiry:';
export const APPROVAL_ESCALATE_TIMER_PREFIX = 'approval-escalate:';
export const DEFAULT_POLICY_VERSION = 'approval-v1';
