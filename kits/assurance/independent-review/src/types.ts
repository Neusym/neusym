import type { ReviewMissingVerdictMode, ReviewQuorumMode } from '@neusym/contract-review';
import type { RuntimeHandles } from '@neusym/sdk';

export interface IndependentReviewRuntime {
  readonly handles: RuntimeHandles;
  readonly defaultReviewerCount: number;
  readonly quorumMode: ReviewQuorumMode;
  readonly minApproveCount: number | undefined;
  readonly requireDistinctAgentDefs: boolean;
  readonly requireDistinctModels: boolean;
  readonly reviewTimeoutMs: number;
  /** Replacement tasks a reviewer gets when its task ends without a valid verdict (`reviewerRetries`). */
  readonly reviewerRetries: number;
  /** Whether a reviewer task's halt code gets no replacement (`noRetryHaltCodes`). */
  readonly isNoRetryHaltCode: (haltCode: string | undefined) => boolean;
  readonly onMissingVerdict: ReviewMissingVerdictMode;
  /** Whether an approved review's findings are saved too (`saveFindings: "always"`). */
  readonly saveApprovedFindings: boolean;
  readonly reviewerRole: string | undefined;
  readonly reviewerAgentDefIds: string[];
  readonly reviewerAgentDefNames: string[];
  readonly defaultArbiterId: string | undefined;
  readonly enforceOnTaskComplete: boolean;
  readonly requireReviewForTools: Set<string>;
}
