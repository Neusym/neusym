import type { ReversibilityPolicyRecord } from '@neusym/contract-reversibility';
import type { RuntimeHandles } from '@neusym/sdk';

export interface ReversibilityGateRuntime {
  readonly handles: RuntimeHandles;
  readonly enforceOnTaskComplete: boolean;
  readonly staticPolicies: ReversibilityPolicyRecord[];
}
