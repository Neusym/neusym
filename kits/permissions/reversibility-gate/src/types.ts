import type { ReversibilityPolicyRecord } from '@nsym/contract-reversibility';
import type { RuntimeHandles } from '@nsym/sdk';

export interface ReversibilityGateRuntime {
  readonly handles: RuntimeHandles;
  readonly enforceOnTaskComplete: boolean;
  readonly staticPolicies: ReversibilityPolicyRecord[];
}
