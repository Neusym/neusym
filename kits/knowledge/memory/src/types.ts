import type { RuntimeHandles } from '@nsym/sdk';

export interface MemoryRuntime {
  readonly handles: RuntimeHandles;
  readonly defaultClaimStatus: "candidate" | "verified";
  readonly maxContextClaims: number;
  readonly minRelevanceScore: number;
  readonly includeCandidateClaimsInContext: boolean;
  readonly decayHalfLifeDays: number;
  readonly minDecayConfidence: number;
}
