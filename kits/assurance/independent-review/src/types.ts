import type { RuntimeHandles } from '@nsym/sdk';

export interface IndependentReviewRuntime {
  readonly handles: RuntimeHandles;
  readonly defaultReviewerCount: number;
  readonly reviewerRole: string | undefined;
  readonly reviewerAgentDefIds: string[];
  readonly defaultArbiterId: string | undefined;
  readonly enforceOnTaskComplete: boolean;
  readonly requireReviewForTools: Set<string>;
}
