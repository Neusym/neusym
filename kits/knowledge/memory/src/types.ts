import type { RuntimeHandles } from '@neusym/sdk';

export interface MemoryRuntime {
  readonly handles: RuntimeHandles;
  readonly defaultClaimStatus: "candidate" | "verified";
  readonly maxContextClaims: number;
  readonly minRelevanceScore: number;
  readonly includeCandidateClaimsInContext: boolean;
  readonly decayHalfLifeDays: number;
  readonly minDecayConfidence: number;
  /** How often a live call sweeps its tenant's candidates (0: only when a host calls `decaySweep`). */
  readonly sweepIntervalMs: number;
  /** When each tenant was last swept by this instance. */
  readonly lastSweepMsByTenant: Map<string, number>;
}
