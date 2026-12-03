import type { EvalAttempt, EvalCase, EvalScorerResult } from '@neusym/contract-evals';
import { MODEL_PORT, type ModelDriver } from '@neusym/contract-model';
import { isTerminalTaskStatus, TASKS_PORT, type TaskRecord, type TasksPort } from '@neusym/contract-tasks';
import { stableHash, type RuntimeContext } from '@neusym/sdk';
import { BINDINGS } from './constants.js';
import { rememberJudgeVerdict } from './helpers.js';
import { redact, redactOutcome } from './recording.js';
import { evaluateAnswerScorer } from './scorers.js';
import { outcomeOf, scoreOutcome } from './scoring.js';
import type { EvalBinding, EvalsRuntime, SuiteRunState } from './types.js';

/** Replays one case once, as a new shadow task bound to the case's recording. */
export const replay = async (
  rt: EvalsRuntime,
  shadow: RuntimeContext,
  evalCase: EvalCase,
  evalRunId: string,
  state: SuiteRunState
): Promise<EvalAttempt> => {
  const { handles, judgeCooldownMs, maxJudgeCallsPerRun, judgeCache } = rt;
  const tasks = handles.requirePort<TasksPort>(TASKS_PORT);
  const task = await tasks.createTask(shadow, {
    prompt: evalCase.input.prompt,
    contextItems: evalCase.input.contextItems,
    ...(state.agentDefId !== undefined ? { agentDefId: state.agentDefId } : {}),
    ...(evalCase.input.outputSchema !== undefined ? { outputSchema: evalCase.input.outputSchema } : {}),
  });
  const binding: EvalBinding = { taskId: task.id, caseId: evalCase.id, evalRunId };
  await handles.storeFor(shadow).commit({
    writes: [{ kind: 'put', collection: BINDINGS, id: task.id, data: binding as unknown as Record<string, unknown>, expectedVersion: 0 }],
  });
  let final: TaskRecord | undefined;
  let error: string | undefined;
  try {
    final = await tasks.runTask(shadow, task.id);
  } catch (err) {
    error = redact(rt, shadow, err instanceof Error ? err.message : String(err));
    final = await tasks.getTask(shadow, task.id);
  } finally {
    // Clean up the binding once the replay task reaches a terminal state (waiting tasks keep it if resumed).
    if (final && isTerminalTaskStatus(final.status)) {
      try {
        const store = handles.storeFor(shadow);
        const doc = await store.get<EvalBinding>(BINDINGS, task.id);
        if (doc) {
          await store.commit({ writes: [{ kind: 'delete', collection: BINDINGS, id: task.id, expectedVersion: doc.version }] });
        }
      } catch {
        // Best-effort cleanup; never hide the replay result.
      }
    }
  }
  const run = await tasks.getLatestRunForTask(shadow, task.id);
  // The report keeps the replay's answer, so it is redacted like the case it is scored against.
  const outcome = redactOutcome(rt, shadow, outcomeOf(final ?? task, run));
  const failures = scoreOutcome(evalCase.expect, outcome, {
    prompt: evalCase.input.prompt,
    contextItems: evalCase.input.contextItems,
    recordedTools: evalCase.recordedTools,
    baseline: evalCase.baseline,
  });
  const deterministicPassed = failures.length === 0 && error === undefined;

  let scorerResult: EvalScorerResult | undefined;
  const needsScorer = evalCase.expect.scorer !== undefined || evalCase.expect.correction !== undefined;
  if (needsScorer && error === undefined) {
    const spec = evalCase.expect.scorer;
    if (spec?.kind === 'model-judge') {
      const threshold = spec.minScore ?? 0.85;
      if (!deterministicPassed) {
        scorerResult = {
          kind: 'model-judge',
          passed: false,
          score: 0,
          threshold,
          rationale: 'Skipped model judge because deterministic checks failed.',
        };
      } else if (
        state.judgeCallsUsed >= maxJudgeCallsPerRun ||
        // review #92: a call is only made if the dearest call so far still fits under the cap,
        // so the cap is not overshot by the next call (the first call's cost is unknown).
        (state.maxJudgeCostUsd !== undefined &&
          state.judgeCostUsed + state.maxJudgeCallCostSeen > state.maxJudgeCostUsd) ||
        (state.maxJudgeCostUsd !== undefined && state.judgeCostUsed >= state.maxJudgeCostUsd)
      ) {
        scorerResult = {
          kind: 'model-judge',
          passed: false,
          score: 0,
          threshold,
          rationale: 'Judge call cap or maxJudgeCostUsd budget reached.',
          skipped: 'cost_cap',
        };
      } else {
        // review #90: one candidate's cooldown never leaves another candidate's answer unjudged.
        const cacheKey = JSON.stringify([shadow.tenantId, state.agentDefId ?? null, evalCase.id]);
        const answerHash = stableHash(outcome.output ?? '');
        const cached = judgeCache.get(cacheKey);
        if (judgeCooldownMs > 0 && cached && shadow.nowMs() - cached.atMs < judgeCooldownMs) {
          state.judgeSkippedCooldown++;
          scorerResult =
            cached.answerHash === answerHash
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
        } else {
          const model = handles.getPort<ModelDriver>(MODEL_PORT);
          scorerResult = await evaluateAnswerScorer(
            shadow,
            { prompt: evalCase.input.prompt, answer: outcome.output ?? '', expect: evalCase.expect },
            model
          );
          if (scorerResult && scorerResult.skipped !== 'no_model') {
            state.judgeCallsUsed++;
            state.judgeCostUsed += scorerResult.judgeCostUsd ?? 0;
            state.maxJudgeCallCostSeen = Math.max(state.maxJudgeCallCostSeen, scorerResult.judgeCostUsd ?? 0);
            if (judgeCooldownMs > 0) {
              rememberJudgeVerdict(judgeCache, cacheKey, { atMs: shadow.nowMs(), answerHash, result: scorerResult }, judgeCooldownMs);
            }
          }
        }
      }
    } else {
      scorerResult = await evaluateAnswerScorer(shadow, {
        prompt: evalCase.input.prompt,
        answer: outcome.output ?? '',
        expect: evalCase.expect,
      });
    }
    if (scorerResult && !scorerResult.passed && scorerResult.unscored !== true) {
      failures.push(`scorer (${scorerResult.kind}): ${scorerResult.rationale}`);
    }
  }

  // An unscored judge result (no verdict) leaves the attempt to its deterministic checks.
  const passed = deterministicPassed && (scorerResult === undefined || scorerResult.unscored === true || scorerResult.passed);
  return {
    taskId: task.id,
    ...(run !== undefined ? { runId: run.id } : {}),
    outcome,
    passed,
    deterministicPassed,
    ...(scorerResult !== undefined ? { scorerResult } : {}),
    failures,
    ...(error !== undefined ? { error } : {}),
  };
};
