import type { ReviewQuorumMode } from '@neusym/contract-review';
import type { RuntimeHandles } from '@neusym/sdk';

export interface IndependentReviewRuntime {
  readonly handles: RuntimeHandles;
  readonly defaultReviewerCount: number;
  readonly quorumMode: ReviewQuorumMode;
  readonly minApproveCount: number | undefined;
  readonly requireDistinctAgentDefs: boolean;
  readonly requireDistinctModels: boolean;
  readonly reviewTimeoutMs: number;
  readonly reviewerRole: string | undefined;
  readonly reviewerAgentDefIds: string[];
  readonly defaultArbiterId: string | undefined;
  readonly enforceOnTaskComplete: boolean;
  readonly requireReviewForTools: Set<string>;
}
