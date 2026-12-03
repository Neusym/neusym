import type { EvalScorerResult, EvalSuiteKind, EvalSuiteSummary, RecordedToolCall } from '@neusym/contract-evals';
import type { RuntimeHandles } from '@neusym/sdk';
import type { RECORDING_KIND, SUITE_KIND } from './constants.js';

export interface StoredSuite {
  kind: typeof SUITE_KIND;
  /** Suite kind: `'replay'` (default when omitted) or `'trial'`. */
  suiteKind?: EvalSuiteKind;
  suite: string;
  cases: number;
  baselinePassed: number;
  heldOut?: boolean;
  locked?: boolean;
  description?: string;
  lastRun?: EvalSuiteSummary['lastRun'];
  createdAt: string;
}

/** Ties a replay task to the case whose recording answers its tool calls. */
export interface EvalBinding {
  taskId: string;
  caseId: string;
  evalRunId: string;
  /**
   * How many recorded entries each distinct call (`toolName\0argsKey`) has consumed. Kept on the
   * binding, not in memory, so a replay that parks (`waiting`) and resumes later, or in another
   * process, continues where it stopped instead of re-reading the first entry.
   */
  cursors?: Record<string, number>;
}

/** The tool executions of one live run, in call order. */
export interface StoredRecording {
  /** Every recording carries this, so one index lists them all (for pruning). */
  kind?: typeof RECORDING_KIND;
  runId: string;
  taskId?: string;
  calls: RecordedToolCall[];
  /** When the last call was appended. */
  updatedAt?: string;
}

export interface SuiteRunState {
  readonly agentDefId?: string;
  readonly maxJudgeCostUsd?: number;
  judgeCallsUsed: number;
  judgeCostUsed: number;
  /** The dearest single judge call so far, reserved before the next one (review #92). */
  maxJudgeCallCostSeen: number;
  judgeSkippedCooldown: number;
}

/** A model-judge verdict kept for `judgeCooldownMs`, with the answer it judged. */
export interface JudgeCacheEntry {
  readonly atMs: number;
  readonly answerHash: string;
  readonly result: EvalScorerResult;
}

export interface EvalsRuntime {
  readonly handles: RuntimeHandles;
  readonly autoCaptureSuite: string;
  readonly maxRepeats: number;
  readonly liveReadsOnMiss: boolean;
  readonly recordLiveCalls: boolean;
  readonly recordingRetentionDays: number;
  readonly judgeCooldownMs: number;
  readonly maxJudgeCallsPerRun: number;
  readonly judgeEstimatedCostPerCallUsd: number;
  readonly costRegressionRatio: number;
  readonly autoCaptureScorerFeedback: boolean;
  readonly trialRole: string;
  readonly verifyRole: string;
  readonly trialDeadlineMs: number;
  /** Judge verdicts kept for the cooldown, oldest first (see `rememberJudgeVerdict`). */
  readonly judgeCache: Map<string, JudgeCacheEntry>;
  readonly recordingQueues: Map<string, Promise<void>>;
}
