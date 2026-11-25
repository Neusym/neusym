import type { ArtifactRecord, ArtifactsPort } from '@nsym/contract-artifacts';
import { BUDGET_HALT_CODE_PREFIX } from '@nsym/contract-budget';
import {
  type EvalAttempt,
  type EvalCaseResult,
  type EvalCompletedPayload,
  type EvalOutcome,
  type EvalRunReport,
  type EvalRunState,
  type EvalTargetRef,
  type EvalVerdict,
  type EvidenceFieldCheck,
  type TrialArm,
  type TrialCase,
} from '@nsym/contract-evals';
import {
  compareText,
  EVIDENCE_FIELD_PATH_RE,
  readOwnDottedPath,
  type RuntimeContext,
} from '@nsym/sdk';
import { compareEvalCosts } from './scorers.js';

/** Maximum trusted JSON evidence artifact size (bytes) inspected for trial checks. */
export const MAX_TRIAL_EVIDENCE_JSON_BYTES = 262_144;
/** Maximum newest trusted JSON evidence artifacts inspected per trial attempt. */
export const MAX_TRIAL_EVIDENCE_CANDIDATES = 20;
/** Maximum evidence field checks allowed on a single trial case. */
export const MAX_TRIAL_EVIDENCE_CHECKS = 16;

export const TRIAL_DEADLINE_TIMER_PREFIX = 'eval-trial-deadline:';
export const TRIAL_CONTENT_NOT_KEPT = '[content not kept]';

export function trialDeadlineTimerId(evalRunId: string): string {
  return `${TRIAL_DEADLINE_TIMER_PREFIX}${evalRunId}`;
}

export function evalRunIdFromDeadlineTimer(ref: string): string | undefined {
  if (!ref.startsWith(TRIAL_DEADLINE_TIMER_PREFIX)) return undefined;
  const id = ref.slice(TRIAL_DEADLINE_TIMER_PREFIX.length);
  return id.length > 0 ? id : undefined;
}

function round(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

function isJsonContentType(contentType: string): boolean {
  const mime = contentType.split(';', 1)[0]!.trim().toLowerCase();
  return mime === 'application/json' || mime.endsWith('+json');
}

export function validateEvidenceFieldChecks(checks: readonly EvidenceFieldCheck[]): void {
  if (!Array.isArray(checks) || checks.length > MAX_TRIAL_EVIDENCE_CHECKS) {
    throw new Error(`Trial case check.evidence must contain at most ${MAX_TRIAL_EVIDENCE_CHECKS} field checks.`);
  }
  for (const check of checks) {
    if (!check || typeof check !== 'object') {
      throw new Error('Each trial evidence check must be an object with path and equals.');
    }
    if (typeof check.path !== 'string' || !EVIDENCE_FIELD_PATH_RE.test(check.path)) {
      throw new Error(`Invalid trial evidence field path "${String(check.path)}".`);
    }
    const eq = check.equals;
    const validEq =
      typeof eq === 'string' ||
      typeof eq === 'boolean' ||
      (typeof eq === 'number' && Number.isFinite(eq));
    if (!validEq) {
      throw new Error(`Trial evidence check "${check.path}" equals must be a string, boolean, or finite number.`);
    }
  }
}

/**
 * Evaluates trusted JSON evidence artifacts of a trial task against required field checks,
 * using the same own-property dotted path semantics and size/candidate limits as completion-gate.
 */
export async function checkTrustedTrialEvidence(
  ctx: RuntimeContext,
  artifacts: ArtifactsPort | undefined,
  taskId: string,
  checks: readonly EvidenceFieldCheck[]
): Promise<{ passed: boolean; failures: string[] }> {
  if (checks.length === 0) return { passed: true, failures: [] };
  if (!artifacts) {
    return {
      passed: false,
      failures: ['evidence: artifacts port is not bound; cannot inspect trusted evidence.'],
    };
  }
  const taskArtifacts: readonly ArtifactRecord[] = await artifacts.listArtifacts(ctx, { taskId });
  const candidates = taskArtifacts
    .filter(
      (a) =>
        a.kind === 'evidence' &&
        a.trusted === true &&
        isJsonContentType(a.contentType) &&
        a.sizeBytes <= MAX_TRIAL_EVIDENCE_JSON_BYTES
    )
    .sort(
      (a, b) =>
        compareText(b.createdAt, a.createdAt) || b.version - a.version || compareText(b.id, a.id)
    )
    .slice(0, MAX_TRIAL_EVIDENCE_CANDIDATES);

  const parsedDocs: unknown[] = [];
  for (const candidate of candidates) {
    const loaded = await artifacts.getArtifactContent(ctx, candidate.id);
    if (!loaded) continue;
    const rawText =
      loaded.text !== undefined
        ? loaded.text
        : new TextDecoder('utf-8', { fatal: false }).decode(loaded.content);
    try {
      parsedDocs.push(JSON.parse(rawText));
    } catch {
      // Malformed JSON cannot satisfy a structured evidence check.
    }
  }

  const satisfied = parsedDocs.some((doc) =>
    checks.every((check) => {
      const res = readOwnDottedPath(doc, check.path);
      return res.found && res.value === check.equals;
    })
  );
  if (satisfied) return { passed: true, failures: [] };
  const summary = checks.map((c) => `${c.path}=${JSON.stringify(c.equals)}`).join(', ');
  return {
    passed: false,
    failures: [`evidence: no trusted JSON evidence artifact matched (${summary}).`],
  };
}

export interface TrialSlot {
  readonly caseId: string;
  readonly attempt: number;
  readonly arm: TrialArm;
  readonly taskId: string;
  readonly agentDefId?: string;
  readonly target?: EvalTargetRef;
  result?: EvalAttempt;
}

export interface TrialRunInternalState {
  readonly cases: readonly TrialCase[];
  readonly slots: TrialSlot[];
  readonly keepContent: boolean;
  readonly ratioThreshold: number;
  readonly paired: boolean;
  readonly maxJudgeCostUsd?: number;
  judgeCallsUsed: number;
  judgeCostUsed: number;
  maxJudgeCallCostSeen: number;
  judgeSkippedCooldown: number;
}

export interface StoredTrialRun extends EvalRunReport {
  readonly _trial?: TrialRunInternalState;
}

export function stripTrialInternal(doc: StoredTrialRun): EvalRunReport {
  if (!('_trial' in doc)) return doc;
  const { _trial: _ignored, ...report } = doc;
  return report;
}

function verdictOf(baselinePassed: boolean, passedAll: boolean): EvalVerdict {
  if (baselinePassed) return passedAll ? 'pass' : 'regressed';
  return passedAll ? 'fixed' : 'fail';
}

function meanDurationMs(attempts: readonly EvalAttempt[]): number | undefined {
  const durations = attempts
    .map((a) => a.outcome.durationMs)
    .filter((d): d is number => typeof d === 'number' && Number.isFinite(d));
  if (durations.length === 0) return undefined;
  return durations.reduce((sum, d) => sum + d, 0) / durations.length;
}

function applyPairedRatioChecks(
  trialCase: TrialCase,
  candidateAttempts: readonly EvalAttempt[],
  baselineAttempts: readonly EvalAttempt[]
): EvalAttempt[] {
  const expect = trialCase.check.expect;
  if (!expect || (expect.maxCostRatio === undefined && expect.maxTokenRatio === undefined)) {
    return [...candidateAttempts];
  }
  return candidateAttempts.map((cand, idx) => {
    const base = baselineAttempts[idx] ?? baselineAttempts[0];
    if (!base) return cand;
    const extraFailures: string[] = [];
    if (
      expect.maxCostRatio !== undefined &&
      base.outcome.costUsd !== undefined &&
      base.outcome.costUsd > 0 &&
      cand.outcome.costUsd !== undefined &&
      cand.outcome.costUsd / base.outcome.costUsd > expect.maxCostRatio
    ) {
      extraFailures.push(
        `cost ratio ${round(cand.outcome.costUsd / base.outcome.costUsd)}x exceeds maxCostRatio ${expect.maxCostRatio}x`
      );
    }
    const baseTokens =
      base.outcome.inputTokens !== undefined || base.outcome.outputTokens !== undefined
        ? (base.outcome.inputTokens ?? 0) + (base.outcome.outputTokens ?? 0)
        : undefined;
    const candTokens =
      cand.outcome.inputTokens !== undefined || cand.outcome.outputTokens !== undefined
        ? (cand.outcome.inputTokens ?? 0) + (cand.outcome.outputTokens ?? 0)
        : undefined;
    if (
      expect.maxTokenRatio !== undefined &&
      baseTokens !== undefined &&
      baseTokens > 0 &&
      candTokens !== undefined &&
      candTokens / baseTokens > expect.maxTokenRatio
    ) {
      extraFailures.push(
        `token ratio ${round(candTokens / baseTokens)}x exceeds maxTokenRatio ${expect.maxTokenRatio}x`
      );
    }
    if (extraFailures.length === 0) return cand;
    return {
      ...cand,
      passed: false,
      deterministicPassed: false,
      failures: [...cand.failures, ...extraFailures],
    };
  });
}

function redactAttemptContent(attempt: EvalAttempt): EvalAttempt {
  const { output: _output, ...outcome } = attempt.outcome;
  return {
    ...attempt,
    outcome,
    failures: attempt.failures.map(() => TRIAL_CONTENT_NOT_KEPT),
    ...(attempt.error !== undefined ? { error: TRIAL_CONTENT_NOT_KEPT } : {}),
    ...(attempt.scorerResult !== undefined
      ? { scorerResult: { ...attempt.scorerResult, rationale: TRIAL_CONTENT_NOT_KEPT } }
      : {}),
  };
}

export function finalizeTrialRun(
  doc: StoredTrialRun,
  finalState: Extract<EvalRunState, 'completed' | 'cancelled'>,
  finishedAt: string
): { report: EvalRunReport; payload: EvalCompletedPayload } {
  const state = doc._trial;
  if (!state) {
    throw new Error(`Trial run "${doc.id}" is missing internal state.`);
  }
  const results: EvalCaseResult[] = [];
  const allCandidateAttempts: EvalAttempt[] = [];
  const allBaselineAttempts: EvalAttempt[] = [];

  for (const trialCase of state.cases) {
    const rawCand = state.slots
      .filter((s) => s.caseId === trialCase.id && s.arm === 'candidate' && s.result !== undefined)
      .sort((a, b) => a.attempt - b.attempt)
      .map((s) => s.result!);
    const rawBase = state.paired
      ? state.slots
          .filter((s) => s.caseId === trialCase.id && s.arm === 'baseline' && s.result !== undefined)
          .sort((a, b) => a.attempt - b.attempt)
          .map((s) => s.result!)
      : [];
    const candAttempts = state.paired ? applyPairedRatioChecks(trialCase, rawCand, rawBase) : rawCand;
    allCandidateAttempts.push(...candAttempts);
    allBaselineAttempts.push(...rawBase);

    const passed = candAttempts.filter((a) => a.passed).length;
    const attemptCount = Math.max(1, candAttempts.length);
    const passedAll = candAttempts.length > 0 && passed === candAttempts.length;
    const detPassed = candAttempts.filter((a) => a.deterministicPassed !== false).length;
    const scoredAttempts = candAttempts.filter(
      (a) => a.scorerResult !== undefined && a.scorerResult.unscored !== true
    );
    const baselinePassed = state.paired
      ? rawBase.length > 0 && rawBase.every((a) => a.passed)
      : false;
    const verdict: EvalVerdict = state.paired
      ? verdictOf(baselinePassed, passedAll)
      : passedAll
        ? 'pass'
        : 'fail';
    const costComparison = state.paired
      ? compareEvalCosts(
          rawBase.map((a) => a.outcome),
          candAttempts.map((a) => a.outcome),
          state.ratioThreshold
        )
      : undefined;
    const candDur = state.paired ? meanDurationMs(candAttempts) : undefined;
    const baseDur = state.paired ? meanDurationMs(rawBase) : undefined;
    const caseDurationDeltaMs =
      candDur !== undefined && baseDur !== undefined ? round(candDur - baseDur) : undefined;

    results.push({
      caseId: trialCase.id,
      name: trialCase.name,
      baselinePassed,
      attempts: state.keepContent ? candAttempts : candAttempts.map(redactAttemptContent),
      passRate: round(passed / attemptCount),
      passedAll,
      verdict,
      deterministicPassRate: round(detPassed / attemptCount),
      ...(scoredAttempts.length > 0
        ? {
            scoredPassRate: round(
              scoredAttempts.filter((a) => a.scorerResult!.passed).length / scoredAttempts.length
            ),
          }
        : {}),
      ...(costComparison !== undefined ? { costComparison } : {}),
      ...(state.paired
        ? { baselineAttempts: state.keepContent ? rawBase : rawBase.map(redactAttemptContent) }
        : {}),
      ...(caseDurationDeltaMs !== undefined ? { durationDeltaMs: caseDurationDeltaMs } : {}),
    });
  }

  const allScoredPool = [...allCandidateAttempts, ...allBaselineAttempts];
  const candCount = Math.max(1, allCandidateAttempts.length);
  const caseCount = Math.max(1, results.length);
  const passedAttempts = allCandidateAttempts.filter((a) => a.passed).length;
  const detPassedAttempts = allCandidateAttempts.filter((a) => a.deterministicPassed !== false).length;
  const scoredCandAttempts = allCandidateAttempts.filter(
    (a) => a.scorerResult !== undefined && a.scorerResult.unscored !== true
  );
  const unscoredAttempts = allCandidateAttempts.filter((a) => a.scorerResult?.unscored === true).length;
  const deterministicPassRate = round(detPassedAttempts / candCount);
  const scoredPassRate =
    scoredCandAttempts.length > 0
      ? round(scoredCandAttempts.filter((a) => a.scorerResult!.passed).length / scoredCandAttempts.length)
      : undefined;
  const budgetBound = allScoredPool.some(
    (a) => typeof a.outcome.haltCode === 'string' && a.outcome.haltCode.startsWith(BUDGET_HALT_CODE_PREFIX)
  );
  const manifestIds = [
    ...new Set(
      allCandidateAttempts
        .map((a) => a.outcome.manifestId)
        .filter((m): m is string => typeof m === 'string' && m.length > 0)
    ),
  ];

  const costSummary = state.paired
    ? compareEvalCosts(
        allBaselineAttempts.map((a) => a.outcome),
        allCandidateAttempts.map((a) => a.outcome),
        state.ratioThreshold
      )
    : undefined;
  const costRegressed =
    costSummary !== undefined
      ? costSummary.moreExpensive || results.some((r) => r.costComparison?.moreExpensive === true)
      : undefined;
  const allCandDur = state.paired ? meanDurationMs(allCandidateAttempts) : undefined;
  const allBaseDur = state.paired ? meanDurationMs(allBaselineAttempts) : undefined;
  const durationDeltaMs =
    allCandDur !== undefined && allBaseDur !== undefined ? round(allCandDur - allBaseDur) : undefined;
  const durationRatio =
    allCandDur !== undefined && allBaseDur !== undefined && allBaseDur > 0
      ? round(allCandDur / allBaseDur)
      : undefined;
  const baselinePassRate =
    state.paired && allBaselineAttempts.length > 0
      ? round(allBaselineAttempts.filter((a) => a.passed).length / allBaselineAttempts.length)
      : undefined;
  const baselinePassAllRate = state.paired
    ? round(results.filter((r) => r.baselinePassed).length / caseCount)
    : undefined;

  const passRate = round(passedAttempts / candCount);
  const passAllRate = round(results.filter((r) => r.passedAll).length / caseCount);
  const fixed = state.paired ? results.filter((r) => r.verdict === 'fixed').length : 0;
  const regressed = state.paired ? results.filter((r) => r.verdict === 'regressed').length : 0;

  const report: EvalRunReport = {
    id: doc.id,
    suite: doc.suite,
    state: finalState,
    trial: true,
    repeats: doc.repeats,
    startedAt: doc.startedAt,
    finishedAt,
    ...(doc.deadlineAt !== undefined ? { deadlineAt: doc.deadlineAt } : {}),
    ...(doc.budgetScopeId !== undefined ? { budgetScopeId: doc.budgetScopeId } : {}),
    budgetBound,
    ...(doc.baselineAgentDefId !== undefined ? { baselineAgentDefId: doc.baselineAgentDefId } : {}),
    ...(doc.baselineTarget !== undefined ? { baselineTarget: doc.baselineTarget } : {}),
    ...(durationDeltaMs !== undefined ? { durationDeltaMs } : {}),
    ...(durationRatio !== undefined ? { durationRatio } : {}),
    ...(baselinePassRate !== undefined ? { baselinePassRate } : {}),
    ...(baselinePassAllRate !== undefined ? { baselinePassAllRate } : {}),
    cases: results,
    passRate,
    passAllRate,
    fixed,
    regressed,
    ...(doc.heldOut !== undefined ? { heldOut: doc.heldOut } : {}),
    ...(doc.agentDefId !== undefined ? { agentDefId: doc.agentDefId } : {}),
    ...(doc.target !== undefined ? { target: doc.target } : {}),
    ...(manifestIds.length > 0 ? { manifestIds } : {}),
    deterministicPassRate,
    ...(scoredPassRate !== undefined ? { scoredPassRate } : {}),
    ...(costSummary !== undefined ? { costSummary } : {}),
    ...(costRegressed !== undefined ? { costRegressed } : {}),
    judgeCalls: state.judgeCallsUsed,
    judgeSkippedCooldown: state.judgeSkippedCooldown,
    judgeCostUsd: round(state.judgeCostUsed),
    unscoredAttempts,
  };

  const hasCostMetrics =
    costSummary !== undefined &&
    (costSummary.baselineCostUsd > 0 ||
      costSummary.candidateCostUsd > 0 ||
      costSummary.baselineTokens > 0 ||
      costSummary.candidateTokens > 0);

  const payload: EvalCompletedPayload = {
    evalRunId: doc.id,
    suite: doc.suite,
    cases: results.length,
    passRate,
    passAllRate,
    regressed,
    fixed,
    trial: true,
    ...(doc.heldOut ? { heldOut: true } : {}),
    ...(doc.agentDefId !== undefined ? { agentDefId: doc.agentDefId } : {}),
    ...(doc.target !== undefined ? { target: doc.target } : {}),
    ...(manifestIds.length > 0 ? { manifestIds } : {}),
    ...(scoredPassRate !== undefined ? { deterministicPassRate, scoredPassRate } : {}),
    ...(costSummary !== undefined && (hasCostMetrics || costRegressed)
      ? { costSummary, ...(costRegressed !== undefined ? { costRegressed } : {}) }
      : {}),
    ...(unscoredAttempts > 0 ? { unscoredAttempts } : {}),
    ...(durationDeltaMs !== undefined ? { durationDeltaMs } : {}),
    ...(durationRatio !== undefined ? { durationRatio } : {}),
  };

  return { report, payload };
}
