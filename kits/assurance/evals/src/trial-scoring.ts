import { ARTIFACTS_PORT, type ArtifactsPort } from '@neusym/contract-artifacts';
import {
  CODE_EVAL_TRIAL_NOT_STARTED,
  CODE_EVAL_TRIAL_PARKED,
  type EvalAttempt,
  type EvalExpectation,
  type EvalOutcome,
  type EvalScorerResult,
  type TrialCase,
} from '@neusym/contract-evals';
import { MODEL_PORT, type ModelDriver } from '@neusym/contract-model';
import { TASKS_PORT, type TaskRecord, type TasksPort } from '@neusym/contract-tasks';
import { stableHash, type RuntimeContext } from '@neusym/sdk';
import { rememberJudgeVerdict } from './helpers.js';
import { recordedToolCalls, redact, redactOutcome } from './recording.js';
import { evaluateAnswerScorer } from './scorers.js';
import { outcomeOf, scoreOutcome } from './scoring.js';
import { checkTrustedTrialEvidence, type TrialRunInternalState, type TrialSlot } from './trials.js';
import type { EvalsRuntime } from './types.js';

export const evaluateScorerWithBudget = async (
  rt: EvalsRuntime,
  ctx: RuntimeContext,
  caseId: string,
  agentDefId: string | undefined,
  prompt: string,
  answer: string,
  expect: EvalExpectation,
  deterministicPassed: boolean,
  state: {
    readonly maxJudgeCostUsd?: number;
    judgeCallsUsed: number;
    judgeCostUsed: number;
    maxJudgeCallCostSeen: number;
    judgeSkippedCooldown: number;
  }
): Promise<EvalScorerResult | undefined> => {
  const { handles, judgeCooldownMs, maxJudgeCallsPerRun, judgeCache } = rt;
  const spec = expect.scorer;
  if (spec === undefined && expect.correction === undefined) return undefined;
  if (spec?.kind === 'model-judge') {
    const threshold = spec.minScore ?? 0.85;
    if (!deterministicPassed) {
      return {
        kind: 'model-judge',
        passed: false,
        score: 0,
        threshold,
        rationale: 'Skipped model judge because deterministic checks failed.',
      };
    }
    if (
      state.judgeCallsUsed >= maxJudgeCallsPerRun ||
      (state.maxJudgeCostUsd !== undefined &&
        state.judgeCostUsed + state.maxJudgeCallCostSeen > state.maxJudgeCostUsd) ||
      (state.maxJudgeCostUsd !== undefined && state.judgeCostUsed >= state.maxJudgeCostUsd)
    ) {
      return {
        kind: 'model-judge',
        passed: false,
        score: 0,
        threshold,
        rationale: 'Judge call cap or maxJudgeCostUsd budget reached.',
        skipped: 'cost_cap',
      };
    }
    const cacheKey = JSON.stringify([ctx.tenantId, agentDefId ?? null, caseId]);
    const answerHash = stableHash(answer);
    const cached = judgeCache.get(cacheKey);
    if (judgeCooldownMs > 0 && cached && ctx.nowMs() - cached.atMs < judgeCooldownMs) {
      state.judgeSkippedCooldown++;
      return cached.answerHash === answerHash
        ? { ...cached.result, skipped: 'cooldown', judgeCostUsd: 0 }
        : {
            kind: 'model-judge',
            passed: false,
            score: 0,
            threshold,
            rationale: 'Skipped model judge due to per-case cooldown; this answer has no verdict.',
            skipped: 'cooldown',
            unscored: true,
            judgeCostUsd: 0,
          };
    }
    const model = handles.getPort<ModelDriver>(MODEL_PORT);
    const res = await evaluateAnswerScorer(ctx, { prompt, answer, expect }, model);
    if (res && res.skipped !== 'no_model') {
      state.judgeCallsUsed++;
      state.judgeCostUsed += res.judgeCostUsd ?? 0;
      state.maxJudgeCallCostSeen = Math.max(state.maxJudgeCallCostSeen, res.judgeCostUsd ?? 0);
      if (judgeCooldownMs > 0) {
        rememberJudgeVerdict(judgeCache, cacheKey, { atMs: ctx.nowMs(), answerHash, result: res }, judgeCooldownMs);
      }
    }
    return res;
  }
  return evaluateAnswerScorer(ctx, { prompt, answer, expect });
};

export const scoreTrialSlot = async (
  rt: EvalsRuntime,
  ctx: RuntimeContext,
  trialCase: TrialCase,
  slot: TrialSlot,
  task: TaskRecord | undefined,
  runState: TrialRunInternalState,
  verifyTask?: TaskRecord,
  extraFailures: readonly string[] = []
): Promise<EvalAttempt> => {
  const { handles } = rt;
  const armPatch = runState.paired ? { arm: slot.arm } : {};
  if (!task) {
    return {
      taskId: slot.taskId,
      ...(slot.verifyTaskId !== undefined ? { verifyTaskId: slot.verifyTaskId } : {}),
      ...armPatch,
      outcome: { status: 'failed', haltCode: CODE_EVAL_TRIAL_NOT_STARTED, steps: 0 },
      passed: false,
      deterministicPassed: false,
      failures: [`trial task was never started (${CODE_EVAL_TRIAL_NOT_STARTED})`],
    };
  }
  const tasks = handles.requirePort<TasksPort>(TASKS_PORT);
  const run = await tasks.getLatestRunForTask(ctx, task.id);
  const rawOutcome = outcomeOf(task, run);
  let durationMs: number | undefined;
  if (run) {
    const startMs = Date.parse(run.createdAt);
    const endMs = Date.parse(run.updatedAt || task.updatedAt);
    if (Number.isFinite(startMs) && Number.isFinite(endMs)) {
      durationMs = Math.max(0, endMs - startMs);
    }
  }
  const outcome: EvalOutcome = redactOutcome(rt, ctx, {
    ...rawOutcome,
    ...(durationMs !== undefined ? { durationMs } : {}),
  });
  const expect: EvalExpectation = { status: 'completed', ...(trialCase.check.expect ?? {}) };
  const { maxCostRatio: _cr, maxTokenRatio: _tr, ...slotExpect } = expect;
  const recordedTools = run ? await recordedToolCalls(rt, ctx, run.id) : [];
  const failures = scoreOutcome(slotExpect, outcome, {
    prompt: trialCase.input.prompt,
    ...(trialCase.input.contextItems !== undefined ? { contextItems: trialCase.input.contextItems } : {}),
    recordedTools,
  });
  if (task.haltCode === CODE_EVAL_TRIAL_PARKED && task.haltReason) {
    failures.push(redact(rt, ctx, task.haltReason));
  }
  for (const f of extraFailures) failures.push(redact(rt, ctx, f));

  const hasVerifyStage = trialCase.check.verify !== undefined;
  if (hasVerifyStage) {
    if (!verifyTask) {
      if (extraFailures.length === 0) {
        failures.push('verify: verification task did not run.');
      }
    } else if (verifyTask.status !== 'completed') {
      failures.push(
        `verify: verification task "${verifyTask.id}" ended "${verifyTask.status}"${verifyTask.haltCode ? ` (${verifyTask.haltCode})` : ''}.`
      );
    }
  }
  const evidenceChecks = trialCase.check.evidence ?? [];
  if (evidenceChecks.length > 0) {
    const evidenceTaskId = hasVerifyStage ? verifyTask?.id : task.id;
    if (evidenceTaskId) {
      const artifacts = handles.getPort<ArtifactsPort>(ARTIFACTS_PORT);
      const evRes = await checkTrustedTrialEvidence(ctx, artifacts, evidenceTaskId, evidenceChecks);
      if (!evRes.passed) failures.push(...evRes.failures);
    } else if (!hasVerifyStage) {
      failures.push('evidence: no task available for evidence inspection.');
    }
  }
  const deterministicPassed = failures.length === 0;
  const scorerResult = await evaluateScorerWithBudget(
    rt,
    ctx,
    trialCase.id,
    slot.target ? `${slot.agentDefId ?? ''}:${slot.target.kind}:${slot.target.id}` : slot.agentDefId,
    trialCase.input.prompt,
    outcome.output ?? '',
    slotExpect,
    deterministicPassed,
    runState
  );
  if (scorerResult && !scorerResult.passed && scorerResult.unscored !== true) {
    failures.push(`scorer (${scorerResult.kind}): ${scorerResult.rationale}`);
  }
  const passed =
    deterministicPassed &&
    (scorerResult === undefined || scorerResult.unscored === true || scorerResult.passed);
  return {
    taskId: task.id,
    ...(run !== undefined ? { runId: run.id } : {}),
    ...(verifyTask !== undefined ? { verifyTaskId: verifyTask.id } : {}),
    ...armPatch,
    outcome,
    passed,
    deterministicPassed,
    ...(scorerResult !== undefined ? { scorerResult } : {}),
    failures,
  };
};
