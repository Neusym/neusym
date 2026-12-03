import {
  CODE_EVAL_SUITE_IS_TRIAL,
  computePairedMcNemarPValue,
  computeWilsonLowerBound,
  EVENT_EVAL_COMPLETED,
  type EvalAttempt,
  type EvalCaseResult,
  type EvalCompletedPayload,
  type EvalCostPreview,
  type EvalRunReport,
  type EvalStatisticalSignificance,
  type EvalTargetRef,
  type RunSuiteOptions,
} from '@neusym/contract-evals';
import { captureAllows, captureOf, type RuntimeContext } from '@neusym/sdk';
import { EVALS_KIT, MAX_CAS_ATTEMPTS, RUNS, SUITES } from './constants.js';
import { codedError, isCasConflict, resolvedSuiteKind, round } from './helpers.js';
import { listCases } from './recording.js';
import { replay } from './replay.js';
import { compareEvalCosts } from './scorers.js';
import { verdictOf } from './scoring.js';
import { applyShadowTargets, assertShadowTargetsSupported } from './suites.js';
import type { EvalsRuntime, StoredSuite, SuiteRunState } from './types.js';

/** What running replay suite `suite` would cost: its replays and judge calls, from the cases' baselines. */
export async function previewSuiteCost(
  rt: EvalsRuntime,
  ctx: RuntimeContext,
  suite: string,
  options: RunSuiteOptions = {}
): Promise<EvalCostPreview> {
  const { handles, maxRepeats, maxJudgeCallsPerRun, judgeEstimatedCostPerCallUsd } = rt;
  const suiteDoc = await handles.storeFor(ctx).get<StoredSuite>(SUITES, suite);
  if (suiteDoc && resolvedSuiteKind(suiteDoc.data) === 'trial') {
    throw codedError(CODE_EVAL_SUITE_IS_TRIAL, `Suite "${suite}" is a trial suite; previewSuiteCost applies only to replay suites.`);
  }
  const cases = await listCases(rt, ctx, suite);
  if (cases.length === 0) throw new Error(`Suite "${suite}" has no cases.`);
  const rawRepeats = options.repeats ?? 1;
  if (typeof rawRepeats !== 'number' || !Number.isFinite(rawRepeats) || rawRepeats < 1) {
    throw new Error(`previewSuiteCost repeats must be a positive finite number, got ${rawRepeats}.`);
  }
  const repeats = Math.min(Math.max(1, Math.floor(rawRepeats)), maxRepeats);
  const totalReplays = cases.length * repeats;
  const estimatedReplayCostUsd = round(cases.reduce((sum, c) => sum + (c.baseline.costUsd ?? 0), 0) * repeats);
  const judgeCases = cases.filter((c) => c.expect.scorer?.kind === 'model-judge').length;
  const estimatedJudgeCalls = Math.min(judgeCases * repeats, maxJudgeCallsPerRun);
  const estimatedJudgeCostUsd = round(estimatedJudgeCalls * judgeEstimatedCostPerCallUsd);
  return {
    suite,
    cases: cases.length,
    repeats,
    totalReplays,
    estimatedReplayCostUsd,
    estimatedJudgeCalls,
    estimatedJudgeCostUsd,
    totalEstimatedCostUsd: round(estimatedReplayCostUsd + estimatedJudgeCostUsd),
  };
}

/**
 * Replays every case of replay suite `suite` (`repeats` times) in shadow mode, scores the attempts,
 * and stores and publishes the run's report.
 */
export async function runSuite(
  rt: EvalsRuntime,
  ctx: RuntimeContext,
  suite: string,
  options: RunSuiteOptions = {}
): Promise<EvalRunReport> {
  const { handles, maxRepeats, costRegressionRatio } = rt;
  const suiteDocCheck = await handles.storeFor(ctx).get<StoredSuite>(SUITES, suite);
  if (suiteDocCheck && resolvedSuiteKind(suiteDocCheck.data) === 'trial') {
    throw codedError(
      CODE_EVAL_SUITE_IS_TRIAL,
      `Suite "${suite}" is a trial suite; use startTrialRun instead of runSuite.`
    );
  }
  const cases = await listCases(rt, ctx, suite);
  if (cases.length === 0) throw new Error(`Suite "${suite}" has no cases.`);
  const rawRepeats = options.repeats ?? 1;
  if (typeof rawRepeats !== 'number' || !Number.isFinite(rawRepeats) || rawRepeats < 1) {
    throw new Error(`runSuite repeats must be a positive finite number, got ${rawRepeats}.`);
  }
  const ratioThreshold = options.costIncreaseThresholdRatio ?? costRegressionRatio;
  if (typeof ratioThreshold !== 'number' || !Number.isFinite(ratioThreshold) || ratioThreshold < 1) {
    throw new Error(`costIncreaseThresholdRatio must be >= 1, got ${ratioThreshold}.`);
  }
  const repeats = Math.min(Math.max(1, Math.floor(rawRepeats)), maxRepeats);
  const evalRunId = ctx.nextId('evalrun');
  const startedAt = ctx.nowIso();
  // Shadow mode: the replay intercept answers tool calls from the recording, and every event
  // the replay commits says it was a shadow run (diagnostics leaves those out of live reports).
  // When evaluating a non-agent candidate (`skill`, `rule_table`, `model_route`), scope a
  // dedicated shadow traceId so the candidate overrides ONLY this shadow evaluation.
  const bundleShadowTargets = (options.bundleTargets ?? [])
    .filter((t) => t.kind !== 'agent_def')
    .map((t) => ({ kind: t.kind, id: t.id }));
  const shadowTargets: EvalTargetRef[] = [
    ...(options.target !== undefined && options.target.kind !== 'agent_def' ? [options.target] : []),
    ...bundleShadowTargets,
  ];
  const hasShadowTarget = shadowTargets.length > 0;
  assertShadowTargetsSupported(rt, shadowTargets);
  const shadow: RuntimeContext = hasShadowTarget
    ? { ...ctx, mode: 'shadow', traceId: `${ctx.traceId}:eval:${evalRunId}` }
    : { ...ctx, mode: 'shadow' };

  const store = handles.storeFor(ctx);
  const suiteDocInitial = await store.get<StoredSuite>(SUITES, suite);
  const heldOut = suiteDocInitial?.data.heldOut === true;
  const locked = suiteDocInitial?.data.locked === true;
  const runState: SuiteRunState = {
    ...(options.agentDefId !== undefined ? { agentDefId: options.agentDefId } : {}),
    ...(options.maxJudgeCostUsd !== undefined ? { maxJudgeCostUsd: options.maxJudgeCostUsd } : {}),
    judgeCallsUsed: 0,
    judgeCostUsed: 0,
    maxJudgeCallCostSeen: 0,
    judgeSkippedCooldown: 0,
  };

  const results: EvalCaseResult[] = [];
  try {
    for (const evalCase of cases) {
      // Bound again before every case, so a long run's bindings are never swept as stale, and
      // inside the try, so bindings made before a failing one are cleared too.
      if (hasShadowTarget) await applyShadowTargets(rt, shadow, shadowTargets, false);
      const attempts: EvalAttempt[] = [];
      for (let i = 0; i < repeats; i++) attempts.push(await replay(rt, shadow, evalCase, evalRunId, runState));
      const passed = attempts.filter((a) => a.passed).length;
      const passedAll = passed === attempts.length;
      const detPassed = attempts.filter((a) => a.deterministicPassed !== false).length;
      const scoredAttempts = attempts.filter((a) => a.scorerResult !== undefined && a.scorerResult.unscored !== true);
      const costComparison = compareEvalCosts(
        attempts.map(() => evalCase.baseline),
        attempts.map((a) => a.outcome),
        ratioThreshold
      );
      results.push({
        caseId: evalCase.id,
        name: evalCase.name,
        baselinePassed: evalCase.baselinePassed,
        attempts,
        passRate: round(passed / attempts.length),
        passedAll,
        verdict: verdictOf(evalCase.baselinePassed, passedAll),
        deterministicPassRate: round(detPassed / attempts.length),
        ...(scoredAttempts.length > 0
          ? {
              scoredPassRate: round(
                scoredAttempts.filter((a) => a.scorerResult!.passed).length / scoredAttempts.length
              ),
            }
          : {}),
        costComparison,
      });
    }
  } finally {
    if (hasShadowTarget) {
      await applyShadowTargets(rt, shadow, shadowTargets, true);
    }
  }

  const allAttempts = results.flatMap((r) => r.attempts);
  const attemptCount = allAttempts.length;
  const passedAttempts = allAttempts.filter((a) => a.passed).length;
  const detPassedAttempts = allAttempts.filter((a) => a.deterministicPassed !== false).length;
  const allScoredAttempts = allAttempts.filter((a) => a.scorerResult !== undefined && a.scorerResult.unscored !== true);
  // review #90: attempts whose answer has no judge verdict; a release gate refuses a run with any.
  const unscoredAttempts = allAttempts.filter((a) => a.scorerResult?.unscored === true).length;
  const deterministicPassRate = round(detPassedAttempts / attemptCount);
  const scoredPassRate =
    allScoredAttempts.length > 0
      ? round(allScoredAttempts.filter((a) => a.scorerResult!.passed).length / allScoredAttempts.length)
      : undefined;
  const costSummary = compareEvalCosts(
    cases.map((c) => c.baseline),
    allAttempts.map((a) => a.outcome),
    ratioThreshold
  );
  const costRegressed = costSummary.moreExpensive || results.some((r) => r.costComparison?.moreExpensive === true);
  const manifestIds = [
    ...new Set(
      allAttempts
        .map((a) => a.outcome.manifestId)
        .filter((m): m is string => typeof m === 'string' && m.length > 0)
    ),
  ];

  // review #88: a run under capture "metadata" or "none" keeps the metrics and verdicts, never
  // the content: answers, error text, failure quotes and judge rationales are dropped.
  const keepContent = captureAllows(captureOf(ctx), 'content');
  const NOT_KEPT = '[content not kept]';
  const keptResults: EvalCaseResult[] = keepContent
    ? results
    : results.map((r) => ({
        ...r,
        attempts: r.attempts.map((a) => {
          const { output: _output, ...outcome } = a.outcome;
          return {
            ...a,
            outcome,
            failures: a.failures.map(() => NOT_KEPT),
            ...(a.error !== undefined ? { error: NOT_KEPT } : {}),
            ...(a.scorerResult !== undefined ? { scorerResult: { ...a.scorerResult, rationale: NOT_KEPT } } : {}),
          };
        }),
      }));
  const fixedCount = results.filter((r) => r.verdict === 'fixed').length;
  const regressedCount = results.filter((r) => r.verdict === 'regressed').length;
  const statisticalSignificance: EvalStatisticalSignificance = {
    wilsonLowerBound: computeWilsonLowerBound(passedAttempts, attemptCount),
    pairedMcNemarPValue: computePairedMcNemarPValue(regressedCount, fixedCount),
    sampleSize: attemptCount,
  };
  const report: EvalRunReport = {
    id: evalRunId,
    suite,
    repeats,
    startedAt,
    finishedAt: ctx.nowIso(),
    cases: keptResults,
    passRate: round(passedAttempts / attemptCount),
    passAllRate: round(results.filter((r) => r.passedAll).length / results.length),
    fixed: fixedCount,
    regressed: regressedCount,
    heldOut,
    ...(locked ? { locked: true } : {}),
    ...(options.agentDefId !== undefined ? { agentDefId: options.agentDefId } : {}),
    ...(options.target !== undefined ? { target: options.target } : {}),
    ...(bundleShadowTargets.length > 0 ? { bundleTargets: bundleShadowTargets } : {}),
    ...(manifestIds.length > 0 ? { manifestIds } : {}),
    deterministicPassRate,
    ...(scoredPassRate !== undefined ? { scoredPassRate } : {}),
    costSummary,
    costRegressed,
    judgeCalls: runState.judgeCallsUsed,
    judgeSkippedCooldown: runState.judgeSkippedCooldown,
    judgeCostUsd: round(runState.judgeCostUsed),
    unscoredAttempts,
    statisticalSignificance,
  };
  const hasCostMetrics =
    costSummary.baselineCostUsd > 0 ||
    costSummary.candidateCostUsd > 0 ||
    costSummary.baselineTokens > 0 ||
    costSummary.candidateTokens > 0;
  const payload: EvalCompletedPayload = {
    evalRunId,
    suite,
    cases: results.length,
    passRate: report.passRate,
    passAllRate: report.passAllRate,
    regressed: report.regressed,
    fixed: report.fixed,
    ...(heldOut ? { heldOut: true } : {}),
    ...(locked ? { locked: true } : {}),
    ...(options.agentDefId !== undefined ? { agentDefId: options.agentDefId } : {}),
    ...(options.target !== undefined ? { target: options.target } : {}),
    ...(manifestIds.length > 0 ? { manifestIds } : {}),
    ...(scoredPassRate !== undefined ? { deterministicPassRate, scoredPassRate } : {}),
    ...((hasCostMetrics || costRegressed) ? { costSummary, costRegressed } : {}),
    ...(unscoredAttempts > 0 ? { unscoredAttempts } : {}),
    statisticalSignificance,
  };

  for (let attempt = 1; ; attempt++) {
    const suiteDoc = await store.get<StoredSuite>(SUITES, suite);
    if (!suiteDoc) throw new Error(`Suite "${suite}" disappeared during its run.`);
    const nextSuite: StoredSuite = {
      ...suiteDoc.data,
      lastRun: {
        id: evalRunId,
        passRate: report.passRate,
        passAllRate: report.passAllRate,
        regressed: report.regressed,
        fixed: report.fixed,
        finishedAt: report.finishedAt,
      },
    };
    try {
      await store.commit({
        writes: [
          { kind: 'put', collection: RUNS, id: evalRunId, data: report as unknown as Record<string, unknown>, expectedVersion: 0 },
          { kind: 'put', collection: SUITES, id: suite, data: nextSuite as unknown as Record<string, unknown>, expectedVersion: suiteDoc.version },
        ],
        events: [{ type: EVENT_EVAL_COMPLETED, source: EVALS_KIT.id, traceId: ctx.traceId, payload }],
      });
      return report;
    } catch (err) {
      if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
    }
  }
}
