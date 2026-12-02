import type { ReversibilityPolicyRecord } from '@neusym/contract-reversibility';
import type { RuntimeHandles } from '@neusym/sdk';

export interface ReversibilityGateRuntime {
  readonly handles: RuntimeHandles;
  readonly enforceOnTaskComplete: boolean;
  readonly staticPolicies: ReversibilityPolicyRecord[];
  /** A cleanup-tier action with no review@1 provider asks a person instead of passing unreviewed. */
  readonly requireReviewOnCleanupWhenUnbound: boolean;
}
