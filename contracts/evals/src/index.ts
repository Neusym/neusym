import assert from 'node:assert/strict';
import type {
  ContextItem,
  EvidenceFieldCheck,
  EventContract,
  JsonSchema,
  PortContract,
  RuntimeContext,
} from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export type { EvidenceFieldCheck };

export const EVALS_PORT = 'evals@1' as const;

export const CODE_EVAL_SUITE_IS_TRIAL = 'EVAL_SUITE_IS_TRIAL' as const;
export const CODE_EVAL_SUITE_NOT_TRIAL = 'EVAL_SUITE_NOT_TRIAL' as const;
export const CODE_EVAL_SUITE_HELD_OUT_IMMUTABLE = 'EVAL_SUITE_HELD_OUT_IMMUTABLE' as const;
export const CODE_EVAL_SUITE_LOCKED = 'EVAL_SUITE_LOCKED' as const;
export const CODE_EVAL_TRIAL_BUDGET_REQUIRED = 'EVAL_TRIAL_BUDGET_REQUIRED' as const;
export const CODE_EVAL_TRIAL_NOT_CAPTURABLE = 'EVAL_TRIAL_NOT_CAPTURABLE' as const;
export const CODE_EVAL_TRIAL_NOT_STARTED = 'EVAL_TRIAL_NOT_STARTED' as const;
export const CODE_EVAL_TRIAL_PARKED = 'EVAL_TRIAL_PARKED' as const;
export const CODE_EVAL_TRIAL_DEADLINE = 'EVAL_TRIAL_DEADLINE' as const;
export const CODE_EVAL_TRIAL_CANCELLED = 'EVAL_TRIAL_CANCELLED' as const;
export const CODE_EVAL_TRIAL_EVIDENCE_UNAVAILABLE = 'EVAL_TRIAL_EVIDENCE_UNAVAILABLE' as const;
/**
 * `runSuite` was asked to replay a non-agent `target` (or bundle target) that no bound provider can
 * apply to a shadow replay (its port is not bound, or has no shadow override for that kind). The
 * suite is not run: a run without the candidate would report the baseline under the candidate's name.
 */
export const CODE_EVAL_TARGET_UNSUPPORTED = 'EVAL_TARGET_UNSUPPORTED' as const;
/**
 * A side-effecting tool call in a shadow replay that has no recording (a sub-task the replayed task
 * delegated to): refused before the live tool. The same code string as releases@1 shadow gate
 * (`CODE_SHADOW_SIDE_EFFECT_BLOCKED` in @neusym/contract-releases), so the refusal reads the same
 * whichever kit stops the call.
 */
export const CODE_EVAL_SHADOW_SIDE_EFFECT_BLOCKED = 'SHADOW_SIDE_EFFECT_BLOCKED' as const;

export type EvalSuiteKind = 'replay' | 'trial';
export type EvalRunState = 'running' | 'completed' | 'cancelled';
export type TrialArm = 'candidate' | 'baseline';
export type EvalTargetKind = 'agent_def' | 'skill' | 'rule_table' | 'model_route' | 'constraint_set';

export interface EvalTargetRef {
  readonly kind: EvalTargetKind;
  readonly id: string;
}

export const EVALS_CONTRACT: PortContract = {
  port: EVALS_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  hostMembers: contractJson.hostMembers,
  description: contractJson.description,
};

export const EVENT_EVAL_COMPLETED = 'eval.completed' as const;

/** The events this contract owns. */
export const EVALS_EVENTS: readonly EventContract[] = contractJson.events as readonly EventContract[];

export interface EvalCompletedPayload {
  readonly evalRunId: string;
  readonly suite: string;
  readonly cases: number;
  /** Passed attempts over all attempts. */
  readonly passRate: number;
  /** Cases whose every attempt passed (pass^k), over all cases. */
  readonly passAllRate: number;
  /** Cases whose recorded baseline passed but that now fail. */
  readonly regressed: number;
  /** Cases whose recorded baseline failed but that now pass. */
  readonly fixed: number;
  readonly heldOut?: boolean;
  /** The suite was locked (its cases frozen) when this run started. */
  readonly locked?: boolean;
  readonly agentDefId?: string;
  /** Non-agent target evaluated by this run (e.g. a candidate `skill`, `rule_table`, or `model_route` version). */
  readonly target?: EvalTargetRef;
  readonly manifestIds?: readonly string[];
  readonly deterministicPassRate?: number;
  readonly scoredPassRate?: number;
  readonly costSummary?: EvalCostComparison;
  readonly costRegressed?: boolean;
  /** Attempts whose answer got no judge verdict (see `EvalRunReport.unscoredAttempts`); absent when 0. */
  readonly unscoredAttempts?: number;
  /** True for asynchronous live sandbox trial runs. */
  readonly trial?: boolean;
  /** Candidate minus baseline mean duration in ms for paired trial runs. */
  readonly durationDeltaMs?: number;
  /** Candidate / baseline mean duration ratio for paired trial runs (when baseline > 0). */
  readonly durationRatio?: number;
  /** Statistical confidence & paired significance summary over suite attempts/cases. */
  readonly statisticalSignificance?: EvalStatisticalSignificance;
}

export interface EvalStatisticalSignificance {
  /** 95% Wilson score lower confidence bound on pass rate in `[0, 1]`. */
  readonly wilsonLowerBound: number;
  /** Two-sided paired McNemar p-value over discordant `(regressed, fixed)` case pairs in `[0, 1]`. */
  readonly pairedMcNemarPValue?: number;
  /** Number of evaluated attempts contributing to `wilsonLowerBound`. */
  readonly sampleSize: number;
}

export function computeWilsonLowerBound(successes: number, total: number, z = 1.96): number {
  if (!Number.isFinite(total) || total <= 0) return 0;
  const n = Math.floor(total);
  const k = Math.max(0, Math.min(n, Math.floor(successes)));
  const p = k / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = p + z2 / (2 * n);
  const margin = z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n);
  const bound = Math.max(0, Math.min(1, (center - margin) / denom));
  return Math.round(bound * 1_000_000) / 1_000_000;
}

export function computePairedMcNemarPValue(regressed: number, fixed: number): number {
  const b = Math.max(0, Math.floor(regressed));
  const c = Math.max(0, Math.floor(fixed));
  const n = b + c;
  if (n === 0) return 1;
  // Exact two-sided binomial p-value under H0: p = 0.5 for moderate n, normal tail for large n.
  if (n <= 60) {
    const k = Math.min(b, c);
    let tail = 0;
    let comb = 1;
    for (let i = 0; i <= k; i++) {
      if (i > 0) comb = (comb * (n - i + 1)) / i;
      tail += comb;
    }
    const p = Math.min(1, 2 * tail * Math.pow(0.5, n));
    return Math.round(p * 1_000_000) / 1_000_000;
  }
  const diff = Math.abs(b - c) - 1;
  if (diff <= 0) return 1;
  const z = diff / Math.sqrt(n);
  // Complementary error function approximation erfc(z / sqrt(2)) via Abramowitz-Stegun 7.1.26
  const x = z / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const poly =
    t *
    (0.254829592 +
      t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  const erfc = poly * Math.exp(-x * x);
  return Math.round(Math.max(0, Math.min(1, erfc)) * 1_000_000) / 1_000_000;
}

export interface RotateHeldOutSuiteInput {
  readonly previousSuite: string;
  readonly newSuite: string;
  readonly lock?: boolean;
  readonly description?: string;
}

export interface RotateHeldOutSuiteResult {
  readonly previous: EvalSuiteSummary;
  readonly active: EvalSuiteSummary;
}

export type EvalScorerKind = 'exact' | 'token-overlap' | 'rule' | 'model-judge';

export interface EvalScorerSpec {
  readonly kind: EvalScorerKind;
  readonly minScore?: number;
  readonly requiredConcepts?: readonly string[];
  readonly forbiddenConcepts?: readonly string[];
  readonly judgeModel?: string;
}

export interface EvalScorerResult {
  readonly kind: EvalScorerKind;
  readonly passed: boolean;
  readonly score: number;
  readonly threshold: number;
  readonly rationale: string;
  readonly skipped?: 'cooldown' | 'no_model' | 'cost_cap';
  /**
   * True when no verdict was reached (a cooldown skipped the judge for an answer it has not judged):
   * the result is left out of scored pass rates and the attempt stands on its deterministic checks,
   * instead of counting as a failure (review #90).
   */
  readonly unscored?: boolean;
  readonly judgeCostUsd?: number;
}

export interface EvalCostComparison {
  readonly baselineCostUsd: number;
  readonly candidateCostUsd: number;
  readonly costDeltaUsd: number;
  readonly costRatio?: number;
  readonly baselineTokens: number;
  readonly candidateTokens: number;
  readonly tokenDelta: number;
  readonly tokenRatio?: number;
  readonly baselineSteps: number;
  readonly candidateSteps: number;
  readonly stepDelta: number;
  readonly moreExpensive: boolean;
  readonly reasons: readonly string[];
}

export interface EvalCostPreview {
  readonly suite: string;
  readonly cases: number;
  readonly repeats: number;
  readonly totalReplays: number;
  readonly estimatedReplayCostUsd: number;
  readonly estimatedJudgeCalls: number;
  readonly estimatedJudgeCostUsd: number;
  readonly totalEstimatedCostUsd: number;
}

export interface ConfigureSuiteInput {
  readonly kind?: EvalSuiteKind;
  readonly heldOut?: boolean;
  /** Freezes a suite once true: no new cases can be added and the suite cannot be unlocked or modified. */
  readonly locked?: boolean;
  readonly description?: string;
}

export interface TrialCaseInput {
  readonly prompt: string;
  readonly contextItems?: readonly ContextItem[];
  readonly procedureInput?: Readonly<Record<string, unknown>>;
  readonly outputSchema?: JsonSchema;
  /** Optional worker role for the trial attempt task (defaults to the evals kit's `trialRole`). */
  readonly workerRole?: string;
}

export const TRIAL_OUTPUT_REF_KEY = '$fromTrial' as const;

/**
 * A value inside `TrialVerifySpec.procedureInput` replaced with an output of the completed trial
 * attempt before the verification task starts: `{ "$fromTrial": "artifactId", "contentType": "…" }`,
 * `{ "$fromTrial": "taskId" }`, or `{ "$fromTrial": "runId" }`.
 */
export interface TrialOutputRef {
  readonly $fromTrial: 'taskId' | 'runId' | 'artifactId';
  readonly contentType?: string;
  readonly kind?: string;
  readonly key?: string;
}

/**
 * Optional independent verification task dispatched after a trial attempt completes.
 * Any `TrialOutputRef` inside `procedureInput` is resolved from the completed attempt;
 * `check.evidence` then inspects trusted JSON evidence artifacts produced by this verification task.
 */
export interface TrialVerifySpec {
  readonly prompt?: string;
  /** Worker role for the verification task (defaults to the evals kit's `verifyRole`, `'verifier'`). */
  readonly workerRole?: string;
  readonly procedureInput: Readonly<Record<string, unknown>>;
}

export interface TrialCheck {
  /** Existing deterministic and answer-scorer expectations (`status` defaults to `'completed'`). */
  readonly expect?: EvalExpectation;
  /** Field checks on trusted JSON evidence artifacts (of the verification task when `verify` is set, else the attempt task). */
  readonly evidence?: readonly EvidenceFieldCheck[];
  /** Optional post-run deterministic verification task whose trusted evidence grades the attempt. */
  readonly verify?: TrialVerifySpec;
}

export interface TrialCase {
  readonly id: string;
  readonly suite: string;
  readonly seq: number;
  readonly name: string;
  readonly input: TrialCaseInput;
  readonly check: TrialCheck;
  /** Optional production run id this trial case was curated from (excluded from proposal drafting). */
  readonly sourceRunId?: string;
  readonly createdAt: string;
  readonly createdBy?: string;
}

export interface CreateTrialCaseInput {
  readonly name: string;
  readonly input: TrialCaseInput;
  readonly check: TrialCheck;
  /** Optional production run id this trial case was curated from (excluded from proposal drafting). */
  readonly sourceRunId?: string;
}

export interface StartTrialRunOptions {
  /** Attempts per case (k in pass^k); default 1, capped by kit `maxRepeats`. */
  readonly repeats?: number;
  /** Candidate agent definition id pinned on trial tasks. */
  readonly agentDefId?: string;
  /** Optional non-agent target evaluated by this trial run (`skill`, `rule_table`, or `model_route`). */
  readonly target?: EvalTargetRef;
  /** Optional baseline agent definition id run interleaved case-by-case under the same budget cap. */
  readonly pairWith?: string;
  /**
   * Optional baseline version of the same non-agent target, run interleaved case-by-case under the same
   * budget cap. Requires `target` of the same kind (`skill`, `rule_table` or `model_route`) and logical
   * name, with a different id; use `pairWith` to pair agent definitions.
   */
  readonly pairWithTarget?: EvalTargetRef;
  /** Mandatory budget scope limits for `eval:<evalRunId>` (`maxCostUsd` is required). */
  readonly limits: {
    readonly maxCostUsd: number;
    readonly maxTokens?: number;
    readonly maxSteps?: number;
  };
  /** Optional deadline in ms from start (default kit `trialDeadlineMs`, 1 hour). */
  readonly deadlineMs?: number;
  /** Optional cost-regression threshold ratio when `pairWith` is set (default kit `costRegressionRatio`). */
  readonly costIncreaseThresholdRatio?: number;
  /** Optional total USD cap across model-judge calls during this trial run. */
  readonly maxJudgeCostUsd?: number;
}

export interface ImplicitSessionSignalResult {
  readonly sessionId: string;
  readonly signalsDetected: readonly {
    readonly runId: string;
    readonly reason: string;
    readonly labels: readonly string[];
  }[];
  readonly recordedFeedbackIds: readonly string[];
}

/** Deterministic zero-LLM turn check outcome. */
export type TurnCheckName = 'grounded_numbers' | 'errors_handled';

export type TurnCheckStatus = 'pass' | 'fail' | 'na';

export interface TurnCheckResult {
  readonly check: TurnCheckName;
  readonly status: TurnCheckStatus;
  readonly note: string;
  readonly groundedRatio?: number;
  readonly ungrounded?: readonly string[];
  readonly unmentionedTools?: readonly string[];
}

/** What a replay must achieve. Every check given must hold for the attempt to pass. */
export interface EvalExpectation {
  /** The task status the replay must end in (default `completed`). */
  status?: string;
  /** Text the answer must contain (case-sensitive). */
  outputIncludes?: readonly string[];
  /** Text the answer must not contain. */
  outputExcludes?: readonly string[];
  /** Halt codes the replay must not end with (by default, the recorded run's own halt code). */
  forbidHaltCodes?: readonly string[];
  /** Most model steps the replay may take. */
  maxSteps?: number;
  /**
   * When `true` (default 0.9) or a ratio in `(0, 1]`, requires that at least that fraction of
   * numeric claims in the answer appear in the run's recorded tool outputs, prompt, or context.
   */
  requireGroundedNumbers?: boolean | number;
  /**
   * When `true`, requires every unrecovered failed/filtered tool call to be acknowledged in the
   * final answer (by tool name/segment or explicit failure disclosure).
   */
  requireErrorsHandled?: boolean;
  /** Expected reference correction text (e.g. from human feedback) scored by Tier 2 scorers. */
  correction?: string;
  /** Scoring rubric guidance for rule / model-judge answer scorers. */
  rubric?: string;
  /** Tier 2 answer scorer specification. */
  scorer?: EvalScorerSpec;
  /** Hard per-replay USD ceiling checked against `outcome.costUsd`. */
  maxCostUsd?: number;
  /** Maximum ratio of replay cost to baseline cost (when baseline > 0). */
  maxCostRatio?: number;
  /** Maximum ratio of replay tokens to baseline tokens (when baseline > 0). */
  maxTokenRatio?: number;
}

/**
 * One tool execution of a live run, as the run's model was shown it: redacted when `secrets@1` is
 * bound, and passed through the same `context.build` filters the executor applies to a tool result,
 * so a recording never keeps data the model was kept from (another tenant's, for one). Recorded at
 * `action.execute`, so it does not depend on how any executor keeps its conversation. Calls refused
 * before they ran are not recorded: in a replay the guards refuse them again, and the gateway
 * re-checks every replayed result exactly as it checked the live one.
 */
export interface RecordedToolCall {
  /** Model tool call identifier when invoked from a turn (preserves correlation across parallel batches). */
  callId?: string;
  toolName: string;
  args: Record<string, unknown>;
  /**
   * `ok`: the tool returned a result; `error`: it threw; `filtered`: a `context.build` filter kept
   * its result from the model, so neither data nor reason is kept, and a replay treats the call as
   * one the recording never made.
   */
  status: 'ok' | 'error' | 'filtered';
  /** The tool's `data` as the model was shown it (a replay hands back the same payload). */
  data?: unknown;
  /** How old the data was when the tool returned it, when the tool gave `fetchedAtMs`. */
  ageMs?: number;
  untrusted?: boolean;
  /** The error message when `status` is `error`. */
  reason?: string;
}

export interface EvalOutcome {
  status: string;
  haltCode?: string;
  output?: string;
  steps: number;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  modelCalls?: number;
  /** Execution duration in milliseconds (populated for live sandbox trials only). */
  durationMs?: number;
  manifestId?: string;
  agentDefId?: string;
}

export interface EvalCase {
  id: string;
  suite: string;
  /** Position in the suite (capture order); replays run in this order. */
  seq: number;
  name: string;
  source: { runId: string; taskId: string };
  input: { prompt: string; contextItems: readonly ContextItem[]; outputSchema?: JsonSchema };
  recordedTools: readonly RecordedToolCall[];
  baseline: EvalOutcome;
  expect: EvalExpectation;
  /** Whether the recorded run itself met `expect`. */
  baselinePassed: boolean;
  createdAt: string;
}

export interface CaptureCaseInput {
  /** Suite name: letters, digits, `.`, `_` and `-`. */
  suite: string;
  /** The run to capture; or give `taskId` to capture the task's latest run. */
  runId?: string;
  taskId?: string;
  name?: string;
  /** Marks the suite as held-out so feedback auto-capture never pollutes it (only on creation or matching). */
  heldOut?: boolean;
  /**
   * Overrides the default expectation, which is: end `completed`, and not with the recorded run's
   * halt code. Fields given here replace the default's.
   */
  expect?: EvalExpectation;
}

export interface EvalAttempt {
  taskId: string;
  runId?: string;
  /** Optional verification task id when the trial case ran a post-run `verify` stage. */
  verifyTaskId?: string;
  /** Set for paired trial runs (`'candidate'` or `'baseline'`). */
  arm?: TrialArm;
  outcome: EvalOutcome;
  passed: boolean;
  deterministicPassed?: boolean;
  scorerResult?: EvalScorerResult;
  /** Each expectation the attempt missed. */
  failures: string[];
  /** Set when the replayed run threw (for example a failed model call); the attempt did not pass. */
  error?: string;
}

/**
 * `pass` and `fail` keep the recorded baseline's verdict; `fixed` passes every attempt where the
 * baseline failed; `regressed` misses at least one attempt where the baseline passed.
 */
export type EvalVerdict = 'pass' | 'fail' | 'fixed' | 'regressed';

export interface EvalCaseResult {
  caseId: string;
  name: string;
  baselinePassed: boolean;
  attempts: EvalAttempt[];
  passRate: number;
  /** Every attempt passed (pass^k). */
  passedAll: boolean;
  verdict: EvalVerdict;
  deterministicPassRate?: number;
  scoredPassRate?: number;
  costComparison?: EvalCostComparison;
  /** Paired baseline attempts when `startTrialRun` ran with `pairWith`. */
  baselineAttempts?: EvalAttempt[];
  /** Candidate minus baseline mean duration in ms for paired trial runs. */
  durationDeltaMs?: number;
}

export interface EvalRunReport {
  id: string;
  suite: string;
  /** Present on asynchronous trial runs (`'running'`, `'completed'`, or `'cancelled'`); absent or `'completed'` on replay runs. */
  state?: EvalRunState;
  /** True for live sandbox trial runs. */
  trial?: boolean;
  repeats: number;
  startedAt: string;
  finishedAt: string;
  deadlineAt?: string;
  budgetScopeId?: string;
  /** True when at least one trial attempt was halted by its budget scope limits. */
  budgetBound?: boolean;
  baselineAgentDefId?: string;
  /** Baseline non-agent target version of a run paired with `pairWithTarget`. */
  baselineTarget?: EvalTargetRef;
  /** Candidate minus baseline mean duration in ms across paired trial runs. */
  durationDeltaMs?: number;
  /** Candidate / baseline mean duration ratio across paired trial runs (when baseline > 0). */
  durationRatio?: number;
  baselinePassRate?: number;
  baselinePassAllRate?: number;
  cases: EvalCaseResult[];
  /** Passed attempts over all attempts. */
  passRate: number;
  /** Cases whose every attempt passed, over all cases. */
  passAllRate: number;
  fixed: number;
  regressed: number;
  heldOut?: boolean;
  /**
   * The suite was locked when this run started: no case could be added, changed or dropped to fit
   * the candidate. A release gate with `requireLockedHeldOutSuite` accepts only such runs.
   */
  locked?: boolean;
  agentDefId?: string;
  /** Non-agent target evaluated by this run (`skill`, `rule_table`, or `model_route`). */
  target?: EvalTargetRef;
  /**
   * Non-agent targets this run overrode together (`RunSuiteOptions.bundleTargets`), so a release gate
   * can tell whether the run covered every target of a bundle.
   */
  bundleTargets?: readonly EvalTargetRef[];
  manifestIds?: readonly string[];
  deterministicPassRate?: number;
  scoredPassRate?: number;
  costSummary?: EvalCostComparison;
  costRegressed?: boolean;
  judgeCalls?: number;
  judgeSkippedCooldown?: number;
  judgeCostUsd?: number;
  /**
   * Attempts whose answer got no model-judge verdict (the judge was skipped on its per-case
   * cooldown for a different answer). They pass or fail on their deterministic checks alone, so a
   * release gate must not accept a run that has any.
   */
  unscoredAttempts?: number;
  statisticalSignificance?: EvalStatisticalSignificance;
}

export interface EvalSuiteSummary {
  suite: string;
  /** Suite kind: `'replay'` (captured recorded runs, default) or `'trial'` (created live sandbox cases). */
  kind?: EvalSuiteKind;
  cases: number;
  baselinePassed: number;
  heldOut?: boolean;
  locked?: boolean;
  description?: string;
  lastRun?: { id: string; passRate: number; passAllRate: number; regressed: number; fixed: number; finishedAt: string };
}

export interface RunSuiteOptions {
  /** Attempts per case (k in pass^k); default 1. */
  repeats?: number;
  /** Pin replayed tasks to a specific registered agent definition version (e.g. candidate rollout). */
  agentDefId?: string;
  /** Evaluate a candidate `skill`, `rule_table`, or `model_route` version under shadow override. */
  target?: EvalTargetRef;
  /** Optional coordinated bundle of non-agent targets overridden together during shadow evaluation. */
  bundleTargets?: readonly EvalTargetRef[];
  /** Ratio threshold for surfacing a more expensive candidate setup (defaults to kit config). */
  costIncreaseThresholdRatio?: number;
  /** Optional total USD cap across model-judge calls during this suite run. */
  maxJudgeCostUsd?: number;
}

export interface EvalsPort {
  /**
   * Captures a recorded run (its input, the tool calls it executed with their results, and how it
   * ended) as a case in `suite`. Tool calls are those this provider recorded while the run was live,
   * so a run executed while no `evals@1` provider was loaded is captured without them. A run is
   * captured at most once per suite. The prompt, context items, answer and expected texts a case
   * keeps are redacted when `secrets@1` is bound, like its tool data.
   */
  captureCase(ctx: RuntimeContext, input: CaptureCaseInput): Promise<EvalCase>;
  listSuites(ctx: RuntimeContext): Promise<readonly EvalSuiteSummary[]>;
  /** In capture order. */
  listCases(ctx: RuntimeContext, suite: string): Promise<readonly EvalCase[]>;
  /**
   * Replays every case of `suite` as a new task in `shadow` mode: tool calls are answered from the
   * case's recorded results and never reach the live tool, while every guard still runs. A replay
   * task stays bound to its case, so it never reaches a live tool whatever context later resumes it.
   * Cases run in capture order, each case's attempts back to back. Publishes `eval.completed`.
   */
  runSuite(ctx: RuntimeContext, suite: string, options?: RunSuiteOptions): Promise<EvalRunReport>;
  getReport(ctx: RuntimeContext, evalRunId: string): Promise<EvalRunReport | undefined>;
  /**
   * Deletes the tool recordings of live runs last written more than `olderThanDays` days ago
   * (default: the provider's configured retention). Cases already captured keep their own copy, so
   * pruning never changes a suite; a pruned run can only be captured without its tool results.
   */
  pruneRecordings(ctx: RuntimeContext, options?: PruneRecordingsOptions): Promise<PruneRecordingsResult>;
  configureSuite?(ctx: RuntimeContext, suite: string, input: ConfigureSuiteInput): Promise<EvalSuiteSummary>;
  previewSuiteCost?(ctx: RuntimeContext, suite: string, options?: RunSuiteOptions): Promise<EvalCostPreview>;
  scoreSessionSignals?(ctx: RuntimeContext, sessionId: string): Promise<ImplicitSessionSignalResult>;
  /** Creates a synthetic live-sandbox trial case in a `trial`-kind suite. */
  createTrialCase?(ctx: RuntimeContext, suite: string, input: CreateTrialCaseInput): Promise<TrialCase>;
  /** Lists created trial cases of a `trial`-kind suite in sequence order. */
  listTrialCases?(ctx: RuntimeContext, suite: string): Promise<readonly TrialCase[]>;
  /** Starts an asynchronous live metered trial run routed to the dedicated `draft` evaluation workspace. */
  startTrialRun?(ctx: RuntimeContext, suite: string, options: StartTrialRunOptions): Promise<EvalRunReport>;
  /** Cancels an in-flight trial run, halting open trial tasks and closing the report. */
  cancelTrialRun?(ctx: RuntimeContext, evalRunId: string): Promise<EvalRunReport>;
  /**
   * Host-only benchmark rotation: locks `previousSuite` as immutable held-out history and marks
   * `newSuite` as the active held-out suite (optionally locked once populated).
   */
  rotateHeldOutSuite?(ctx: RuntimeContext, input: RotateHeldOutSuiteInput): Promise<RotateHeldOutSuiteResult>;
}

export interface PruneRecordingsOptions {
  olderThanDays?: number;
  /** Delete tool recordings last updated strictly before this ISO-8601 timestamp (`updatedAt < beforeIso`). */
  beforeIso?: string;
}

export interface PruneRecordingsResult {
  /** Recordings deleted. */
  removed: number;
  /** Recordings kept (newer than the cutoff). */
  kept: number;
  /** The cutoff used: recordings last written before it were deleted. */
  before: string;
}

/**
 * Code of the error `captureCase` throws when the run, or the context capturing it, may not keep
 * content (its capture is below `content`): a case copies the run's prompt and answer.
 */
export const EVAL_CAPTURE_NOT_ALLOWED = 'EVAL_CAPTURE_NOT_ALLOWED' as const;

/** A scripted model turn for the contract suite. */
export interface EvalsScriptTurn {
  text?: string;
  toolCalls?: readonly { id: string; toolName: string; args: Record<string, unknown> }[];
}

export interface EvalsContractFixture {
  evals: EvalsPort;
  ctx: RuntimeContext;
  otherTenantCtx: RuntimeContext;
  /**
   * Runs a live task for `prompt` to its end, answering its model turns from `turns`. The fixture's
   * one tool, `lookup` (read, args `{ id: string }`), returns `{ id, value: 'live-<id>' }`. A turn
   * with empty text ends the run `failed` with `EMPTY_MODEL_OUTPUT`.
   */
  record(ctx: RuntimeContext, prompt: string, turns: readonly EvalsScriptTurn[]): Promise<{ taskId: string; runId: string }>;
  /** Queues model turns answered by the next runs, replays included. */
  script(turns: readonly EvalsScriptTurn[]): void;
  /** How many times the live `lookup` tool has executed. */
  liveToolCalls(): number;
  cleanup?: () => Promise<void> | void;
}

export type EvalsContractFixtureBuilder = () => Promise<EvalsContractFixture> | EvalsContractFixture;

export interface EvalsContractCase {
  name: string;
  run(): Promise<void>;
}

const lookup = (callId: string, id: string): EvalsScriptTurn => ({
  toolCalls: [{ id: callId, toolName: 'lookup', args: { id } }],
});

export function buildEvalsContractCases(createFixture: EvalsContractFixtureBuilder): readonly EvalsContractCase[] {
  const withFixture = async (body: (f: EvalsContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.cleanup?.();
    }
  };

  return [
    {
      name: 'captures a recorded run as a case: input, recorded tool results and baseline outcome',
      run: () =>
        withFixture(async ({ evals, ctx, record }) => {
          const rec = await record(ctx, 'Check item 7', [lookup('c1', '7'), { text: 'Item 7 is live-7' }]);
          const c = await evals.captureCase(ctx, { suite: 'smoke', runId: rec.runId });
          assert.equal(c.suite, 'smoke');
          assert.equal(c.seq, 1);
          assert.deepEqual(c.source, rec);
          assert.equal(c.input.prompt, 'Check item 7');
          assert.equal(c.recordedTools.length, 1);
          assert.deepEqual(
            [c.recordedTools[0]!.toolName, c.recordedTools[0]!.args, c.recordedTools[0]!.status, c.recordedTools[0]!.data],
            ['lookup', { id: '7' }, 'ok', { id: '7', value: 'live-7' }]
          );
          assert.equal(c.baseline.status, 'completed');
          assert.equal(c.baseline.output, 'Item 7 is live-7');
          assert.equal(c.expect.status, 'completed');
          assert.equal(c.baselinePassed, true);

          await assert.rejects(evals.captureCase(ctx, { suite: 'smoke', runId: rec.runId }), /already/);
          const byTask = await evals.captureCase(ctx, { suite: 'other', taskId: rec.taskId });
          assert.equal(byTask.source.runId, rec.runId);
          assert.deepEqual((await evals.listSuites(ctx)).map((s) => [s.suite, s.cases]).sort(), [
            ['other', 1],
            ['smoke', 1],
          ]);
        }),
    },
    {
      name: 'replays against recorded tool results without calling the live tool, and scores each attempt',
      run: () =>
        withFixture(async ({ evals, ctx, record, script, liveToolCalls }) => {
          const rec = await record(ctx, 'Check item 7', [lookup('c1', '7'), { text: 'Item 7 is live-7' }]);
          const liveAfterRecording = liveToolCalls();
          await evals.captureCase(ctx, { suite: 'replay', runId: rec.runId, expect: { outputIncludes: ['live-7'] } });

          script([lookup('r1', '7'), { text: 'Still live-7' }]);
          const pass = await evals.runSuite(ctx, 'replay');
          assert.equal(pass.cases[0]!.attempts[0]!.passed, true);
          assert.equal(pass.cases[0]!.verdict, 'pass');
          assert.equal(liveToolCalls(), liveAfterRecording, 'a replayed call is answered from the recording');

          // A call the recording never made is not sent to the live tool; the answer then misses.
          script([lookup('r2', '8'), { text: 'Item 8 is unknown' }]);
          const miss = await evals.runSuite(ctx, 'replay');
          const attempt = miss.cases[0]!.attempts[0]!;
          assert.equal(attempt.passed, false);
          assert.ok(attempt.failures.some((f) => f.includes('live-7')));
          assert.equal(miss.cases[0]!.verdict, 'regressed');
          assert.equal(liveToolCalls(), liveAfterRecording);
        }),
    },
    {
      name: 'reports fixed and regressed cases against their recorded baseline, with pass^k over repeats',
      run: () =>
        withFixture(async ({ evals, ctx, record, script }) => {
          const broken = await record(ctx, 'Summarize', [{ text: '' }]);
          const good = await record(ctx, 'Greet', [{ text: 'all fine' }]);
          const brokenCase = await evals.captureCase(ctx, { suite: 'gate', runId: broken.runId });
          assert.equal(brokenCase.baseline.haltCode, 'EMPTY_MODEL_OUTPUT');
          assert.deepEqual(brokenCase.expect.forbidHaltCodes, ['EMPTY_MODEL_OUTPUT']);
          assert.equal(brokenCase.baselinePassed, false);
          await evals.captureCase(ctx, { suite: 'gate', runId: good.runId, expect: { outputIncludes: ['fine'] } });

          // Cases in capture order, each case's two attempts back to back.
          script([{ text: 'now a summary' }, { text: 'another summary' }, { text: 'broken' }, { text: 'fine again' }]);
          const report = await evals.runSuite(ctx, 'gate', { repeats: 2 });
          assert.deepEqual(
            report.cases.map((c) => [c.verdict, c.passRate, c.passedAll]),
            [
              ['fixed', 1, true],
              ['regressed', 0.5, false],
            ]
          );
          assert.deepEqual([report.repeats, report.passRate, report.passAllRate, report.fixed, report.regressed], [2, 0.75, 0.5, 1, 1]);
          assert.deepEqual(await evals.getReport(ctx, report.id), report);
          const suite = (await evals.listSuites(ctx)).find((s) => s.suite === 'gate');
          assert.deepEqual([suite?.cases, suite?.baselinePassed, suite?.lastRun?.id], [2, 1, report.id]);
        }),
    },
    {
      name: 'keeps suites, cases and reports apart per tenant',
      run: () =>
        withFixture(async ({ evals, ctx, otherTenantCtx, record }) => {
          const rec = await record(ctx, 'p', [{ text: 'ok' }]);
          const c = await evals.captureCase(ctx, { suite: 'mine', runId: rec.runId });
          assert.equal((await evals.listSuites(otherTenantCtx)).length, 0);
          assert.equal((await evals.listCases(otherTenantCtx, 'mine')).length, 0);
          await assert.rejects(evals.runSuite(otherTenantCtx, 'mine'));
          await assert.rejects(evals.captureCase(otherTenantCtx, { suite: 'mine', runId: rec.runId }));
          assert.equal((await evals.listCases(ctx, 'mine'))[0]?.id, c.id);
        }),
    },
  ];
}
