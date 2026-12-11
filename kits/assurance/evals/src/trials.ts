import type { ArtifactRecord, ArtifactsPort } from '@neusym/contract-artifacts';
import { BUDGET_HALT_CODE_PREFIX } from '@neusym/contract-budget';
import {
  computePairedMcNemarPValue,
  computeWilsonLowerBound,
  TRIAL_OUTPUT_REF_KEY,
  type EvalAttempt,
  type EvalCaseResult,
  type EvalCompletedPayload,
  type EvalOutcome,
  type EvalRunReport,
  type EvalRunState,
  type EvalStatisticalSignificance,
  type EvalTargetRef,
  type EvalVerdict,
  type EvidenceFieldCheck,
  type TrialArm,
  type TrialCase,
  type TrialVerifySpec,
} from '@neusym/contract-evals';
import { WORKER_ROLE_RE, type TasksPort } from '@neusym/contract-tasks';
import {
  compareText,
  EVIDENCE_FIELD_PATH_RE,
  readOwnDottedPath,
  type RuntimeContext,
} from '@neusym/sdk';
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

const TRIAL_OUTPUT_REF_FIELDS = new Set([TRIAL_OUTPUT_REF_KEY, 'contentType', 'kind', 'key']);

function walkTrialRefs(
  value: unknown,
  visitRef: (ref: Record<string, unknown>, path: string) => void,
  path = ''
): void {
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((v, i) => walkTrialRefs(v, visitRef, `${path}[${i}]`));
    return;
  }
  const obj = value as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(obj, TRIAL_OUTPUT_REF_KEY)) {
    visitRef(obj, path || '(root)');
    return;
  }
  for (const [k, v] of Object.entries(obj)) {
    walkTrialRefs(v, visitRef, path ? `${path}.${k}` : k);
  }
}

export function trialVerifyUsesArtifactRef(spec: TrialVerifySpec | undefined): boolean {
  if (!spec) return false;
  let uses = false;
  walkTrialRefs(spec.procedureInput, (ref) => {
    if (ref[TRIAL_OUTPUT_REF_KEY] === 'artifactId') uses = true;
  });
  return uses;
}

export function validateTrialVerifySpec(raw: unknown): TrialVerifySpec {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Trial case check.verify must be an object with procedureInput.');
  }
  const obj = raw as Record<string, unknown>;
  let prompt: string | undefined;
  if (obj.prompt !== undefined) {
    if (typeof obj.prompt !== 'string' || obj.prompt.trim().length === 0) {
      throw new Error('Trial case check.verify.prompt must be a non-empty string when provided.');
    }
    prompt = obj.prompt.trim();
  }
  let workerRole: string | undefined;
  if (obj.workerRole !== undefined) {
    if (typeof obj.workerRole !== 'string' || !WORKER_ROLE_RE.test(obj.workerRole)) {
      throw new Error(`Trial case check.verify.workerRole must match ${WORKER_ROLE_RE.source}.`);
    }
    workerRole = obj.workerRole;
  }
  if (
    obj.procedureInput === null ||
    typeof obj.procedureInput !== 'object' ||
    Array.isArray(obj.procedureInput)
  ) {
    throw new Error('Trial case check.verify.procedureInput must be a plain JSON object.');
  }
  let procedureInput: Readonly<Record<string, unknown>>;
  try {
    procedureInput = JSON.parse(JSON.stringify(obj.procedureInput)) as Readonly<Record<string, unknown>>;
  } catch {
    throw new Error('Trial case check.verify.procedureInput must be plain JSON.');
  }
  walkTrialRefs(procedureInput, (ref, path) => {
    for (const key of Object.keys(ref)) {
      if (!TRIAL_OUTPUT_REF_FIELDS.has(key)) {
        throw new Error(`Trial check.verify.procedureInput.${path}: unknown reference field "${key}".`);
      }
    }
    const sel = ref[TRIAL_OUTPUT_REF_KEY];
    if (sel !== 'taskId' && sel !== 'runId' && sel !== 'artifactId') {
      throw new Error(`Trial check.verify.procedureInput.${path}: $fromTrial must be "taskId", "runId" or "artifactId".`);
    }
    for (const key of ['contentType', 'kind', 'key'] as const) {
      if (ref[key] !== undefined && (typeof ref[key] !== 'string' || (ref[key] as string).length === 0)) {
        throw new Error(`Trial check.verify.procedureInput.${path}: ${key} must be a non-empty string.`);
      }
    }
    if (sel !== 'artifactId' && (ref.contentType !== undefined || ref.kind !== undefined || ref.key !== undefined)) {
      throw new Error(`Trial check.verify.procedureInput.${path}: contentType, kind and key only apply to "artifactId".`);
    }
  });
  return {
    ...(prompt !== undefined ? { prompt } : {}),
    ...(workerRole !== undefined ? { workerRole } : {}),
    procedureInput,
  };
}

/** Replaces `$fromTrial` placeholders with deterministic strings for up-front `checkCreateTask` validation. */
export function placeholderTrialVerifyInput(input: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  const walk = (value: unknown): unknown => {
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(walk);
    const obj = value as Record<string, unknown>;
    if (Object.prototype.hasOwnProperty.call(obj, TRIAL_OUTPUT_REF_KEY)) {
      return `trial-placeholder-${String(obj[TRIAL_OUTPUT_REF_KEY])}`;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) out[k] = walk(v);
    return out;
  };
  return walk(input) as Readonly<Record<string, unknown>>;
}

/** Resolves every `$fromTrial` reference inside `input` against a completed trial attempt task. */
export async function resolveTrialVerifyInput(
  ctx: RuntimeContext,
  tasks: TasksPort,
  artifacts: ArtifactsPort | undefined,
  primaryTaskId: string,
  input: Readonly<Record<string, unknown>>
): Promise<{ readonly ok: true; readonly procedureInput: Readonly<Record<string, unknown>> } | { readonly ok: false; readonly error: string }> {
  const resolveOne = async (ref: Record<string, unknown>): Promise<string> => {
    const sel = ref[TRIAL_OUTPUT_REF_KEY];
    if (sel === 'taskId') return primaryTaskId;
    if (sel === 'runId') {
      const run = await tasks.getLatestRunForTask(ctx, primaryTaskId);
      if (!run) throw new Error(`trial task "${primaryTaskId}" has no recorded run.`);
      return run.id;
    }
    if (!artifacts) {
      throw new Error('an artifactId reference requires artifacts@1, which is not bound.');
    }
    const matches = (await artifacts.listArtifacts(ctx, { taskId: primaryTaskId }))
      .filter(
        (a) =>
          (ref.contentType === undefined || a.contentType === ref.contentType) &&
          (ref.kind === undefined || a.kind === ref.kind) &&
          (ref.key === undefined || a.key === ref.key)
      )
      .sort((a, b) => compareText(b.createdAt, a.createdAt) || b.version - a.version || compareText(b.id, a.id));
    if (!matches[0]) {
      throw new Error(`trial task "${primaryTaskId}" produced no matching artifact.`);
    }
    return matches[0].id;
  };
  const walk = async (value: unknown): Promise<unknown> => {
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return Promise.all(value.map(walk));
    const obj = value as Record<string, unknown>;
    if (Object.prototype.hasOwnProperty.call(obj, TRIAL_OUTPUT_REF_KEY)) {
      return resolveOne(obj);
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) out[k] = await walk(v);
    return out;
  };
  try {
    return { ok: true, procedureInput: (await walk(input)) as Readonly<Record<string, unknown>> };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export interface TrialSlot {
  readonly caseId: string;
  readonly attempt: number;
  readonly arm: TrialArm;
  readonly taskId: string;
  /** Deterministic task id of the post-run verification stage when `trialCase.check.verify` is set. */
  readonly verifyTaskId?: string;
  verifySpawned?: boolean;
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
  const statisticalSignificance: EvalStatisticalSignificance = {
    wilsonLowerBound: computeWilsonLowerBound(passedAttempts, allCandidateAttempts.length),
    ...(state.paired ? { pairedMcNemarPValue: computePairedMcNemarPValue(regressed, fixed) } : {}),
    sampleSize: allCandidateAttempts.length,
  };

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
    ...(doc.locked === true ? { locked: true } : {}),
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
    statisticalSignificance,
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
    ...(doc.locked === true ? { locked: true } : {}),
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
    statisticalSignificance,
  };

  return { report, payload };
}
