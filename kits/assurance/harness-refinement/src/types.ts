import type { HarnessLayerKind, RefinementScope, RefinementTriggerKind } from '@neusym/contract-harness-refinement';
import type { JobsPort, JobToken } from '@neusym/contract-jobs';
import type { RuntimeHandles } from '@neusym/sdk';

export interface RefineJobPayload {
  readonly refinementId: string;
  readonly scope: RefinementScope;
  readonly sessionId?: string;
  readonly targetLayer?: HarnessLayerKind;
  readonly targetKey: string;
  readonly agentDefName?: string;
  readonly runIds: readonly string[];
  readonly defectIds: readonly string[];
  readonly triggerKind: RefinementTriggerKind;
  readonly reason: string;
  readonly proposedNote?: {
    readonly key: string;
    readonly title: string;
    readonly content: string;
    readonly ttlMs?: number;
  };
}

export interface HarnessRefinementRuntime {
  readonly handles: RuntimeHandles;
  readonly enableSessionOverlays: boolean;
  readonly defaultNoteTtlMs: number;
  readonly maxNotesPerSession: number;
  readonly maxNoteChars: number;
  readonly autoRefineOnDefects: boolean;
  readonly autoRefineOnStalls: boolean;
  readonly autoRefineOnRecovered: boolean;
  readonly autoRefineOnReviewRejected: boolean;
  readonly refineBudgetScope: string;
  readonly allowUnmeteredRefine: boolean;
  readonly refineModel: string;
  readonly maxRefineTokens: number;
  readonly defaultGlobalPromptTarget: string;
  readonly jobs: {
    deferral?: {
      readonly port: JobsPort;
      readonly token: JobToken<RefineJobPayload>;
    };
  };
}
