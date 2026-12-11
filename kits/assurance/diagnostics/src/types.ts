import type { DefectDefinition, RunDefectRecord, RunSummary, SessionSummary } from '@neusym/contract-diagnostics';
import type { RuntimeHandles } from '@neusym/sdk';
import type { DEFECT_DEF_KIND, RUN_DEFECT_KEY_KIND, RUN_DEFECT_KIND, RUN_KIND, SESSION_KIND } from './constants.js';

export interface StoredDefectDefinition extends DefectDefinition {
  kind: typeof DEFECT_DEF_KIND;
}

export interface StoredRunDefectRecord extends RunDefectRecord {
  kind: typeof RUN_DEFECT_KIND;
}

/** Carries no `runId` or `defectId`, so it never matches the `by_run` or `by_defect` index. */
export interface StoredRunDefectKey {
  kind: typeof RUN_DEFECT_KEY_KIND;
  recordId: string;
}

export interface StoredSession extends SessionSummary {
  kind: typeof SESSION_KIND;
  /** Storage-only exact id sets so counters remain accurate past `MAX_SESSION_IDS` (stripped in `toSession`). */
  _seenTraceIds?: string[];
  _seenTaskIds?: string[];
  _seenRunIds?: string[];
}

/** What one event changes: the run's summary and the session's, each when the event has one. */
export interface EventEffects {
  runId?: string;
  run?: (s: StoredSummary) => void;
  /**
   * Set when the event was committed from another task's work than the one it is about: it may only
   * change a summary that run's own events started, which never takes its trace or session from it.
   */
  existingRunOnly?: boolean;
  session?: (s: StoredSession) => void;
}

export interface StoredSummary extends RunSummary {
  kind: typeof RUN_KIND;
  /** True while the latest model call failed and nothing has ended the run since. */
  interrupted: boolean;
  /** Per-model cost breakdown so multi-model runs are not double-counted in `report('model')`. */
  costByModel?: Record<string, number>;
  /** Total model tool-call JSON argument parse errors observed during this run. */
  argsParseErrorCount?: number;
  /** Guards against double-emitting `run.recovered` on event redelivery. */
  recoveredEmitted?: boolean;
}

export interface AutoDefectRulesRuntime {
  readonly enabled: boolean;
  readonly haltCodes: ReadonlySet<string>;
  readonly guardRefusalThreshold: number;
  readonly toolFailureThreshold: number;
  readonly modelErrorThreshold: number;
  readonly onMcpSchemaDrift: boolean;
  readonly onPlanStepFailed: boolean;
  readonly onBudgetExceeded: boolean;
  readonly onReviewRejected: boolean;
  readonly onSagaCompensationFailed: boolean;
  readonly emitRecoveredRuns: boolean;
}

export interface DiagnosticsRuntime {
  readonly handles: RuntimeHandles;
  readonly maxListedRuns: number;
  readonly maxListedSessions: number;
  readonly autoDefectRules: AutoDefectRulesRuntime;
}
