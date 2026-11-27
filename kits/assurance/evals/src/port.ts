import { ARTIFACTS_PORT, type ArtifactsPort } from '@nsym/contract-artifacts';
import { BUDGET_PORT, type BudgetPort } from '@nsym/contract-budget';
import { CONSTRAINTS_PORT, type ConstraintsPort } from '@nsym/contract-constraints';
import { DIAGNOSTICS_PORT, type DiagnosticsPort } from '@nsym/contract-diagnostics';
import {
  CODE_EVAL_SUITE_HELD_OUT_IMMUTABLE,
  CODE_EVAL_SUITE_IS_TRIAL,
  CODE_EVAL_SUITE_LOCKED,
  CODE_EVAL_SUITE_NOT_TRIAL,
  CODE_EVAL_TRIAL_BUDGET_REQUIRED,
  CODE_EVAL_TRIAL_CANCELLED,
  CODE_EVAL_TRIAL_DEADLINE,
  CODE_EVAL_TRIAL_EVIDENCE_UNAVAILABLE,
  EVAL_CAPTURE_NOT_ALLOWED,
  EVENT_EVAL_COMPLETED,
  type ConfigureSuiteInput,
  type CreateTrialCaseInput,
  type EvalAttempt,
  type EvalCaseResult,
  type EvalCompletedPayload,
  type EvalCostPreview,
  type EvalRunReport,
  type EvalsPort,
  type EvalTargetRef,
  type ImplicitSessionSignalResult,
  type StartTrialRunOptions,
  type TrialCase,
} from '@nsym/contract-evals';
import { MODEL_ROUTER_PORT, type ModelRouterPort } from '@nsym/contract-model-router';
import { RULES_PORT, type RulesPort } from '@nsym/contract-rules';
import { SCHEDULER_PORT, type SchedulerPort } from '@nsym/contract-scheduler';
import { SECRETS_PORT, type SecretsPort } from '@nsym/contract-secrets';
import { SKILLS_PORT, type SkillsPort } from '@nsym/contract-skills';
import { CODE_TRIAL_TARGET_NOT_FOUND, TASKS_PORT, WORKER_ROLE_RE, type TasksPort } from '@nsym/contract-tasks';
import { captureAllows, captureOf, compareText, stableHash, type RuntimeContext } from '@nsym/sdk';
import {
  DAY_MS,
  EVAL_TRIAL_LIVE_ONLY,
  EVALS_KIT,
  MAX_CAS_ATTEMPTS,
  RECORDING_KIND,
  RECORDINGS,
  RUN_NOT_FOUND,
  RUNS,
  SUITE_KIND,
  SUITE_NAME,
  SUITES,
  TRIAL_CASES,
} from './constants.js';
import { codedError, isCasConflict, resolvedSuiteKind, round, toSuiteSummary } from './helpers.js';
import { captureCase, listCases, redactValue } from './recording.js';
import { replay } from './replay.js';
import { compareEvalCosts } from './scorers.js';
import { verdictOf } from './scoring.js';
import { closeOpenTrialRun, listTrialCases } from './trial-lifecycle.js';
import {
  placeholderTrialVerifyInput,
  stripTrialInternal,
  trialDeadlineTimerId,
  trialVerifyUsesArtifactRef,
  validateEvidenceFieldChecks,
  validateTrialVerifySpec,
  type StoredTrialRun,
  type TrialSlot,
} from './trials.js';
import type { EvalsRuntime, StoredRecording, StoredSuite, SuiteRunState } from './types.js';

export function createEvalsPort(rt: EvalsRuntime): EvalsPort {
  const { handles, maxRepeats, recordingRetentionDays, maxJudgeCallsPerRun, judgeEstimatedCostPerCallUsd, costRegressionRatio, trialRole, verifyRole, trialDeadlineMs } = rt;
  const port: EvalsPort = {
    captureCase: (ctx, input) => captureCase(rt, ctx, input),

    async listSuites(ctx) {
      const docs = await handles.storeFor(ctx).query<StoredSuite>(SUITES, { index: 'by_kind', values: [SUITE_KIND] });
      return docs.map(({ data }) => toSuiteSummary(data));
    },

    listCases: (ctx, suite) => listCases(rt, ctx, suite),

    listTrialCases: (ctx, suite) => listTrialCases(rt, ctx, suite),

    async createTrialCase(ctx, suite, input: CreateTrialCaseInput): Promise<TrialCase> {
      if (!SUITE_NAME.test(suite)) {
        throw new Error(`Suite name "${suite}" must be 1-64 letters, digits, ".", "_" or "-".`);
      }
      if (!captureAllows(captureOf(ctx), 'content')) {
        throw codedError(
          EVAL_CAPTURE_NOT_ALLOWED,
          `Trial case in suite "${suite}" may not be created: capture is "${captureOf(ctx)}", and cases keep prompts and expectations (content).`
        );
      }
      if (typeof input.name !== 'string' || input.name.trim().length === 0 || input.name.length > 200) {
        throw new Error('Trial case name must be a non-empty string up to 200 characters.');
      }
      if (!input.input || typeof input.input.prompt !== 'string' || input.input.prompt.trim().length === 0) {
        throw new Error('Trial case input.prompt must be a non-empty string.');
      }
      if (
        input.input.workerRole !== undefined &&
        (typeof input.input.workerRole !== 'string' || !WORKER_ROLE_RE.test(input.input.workerRole))
      ) {
        throw new Error(`Trial case input.workerRole must match ${WORKER_ROLE_RE.source}.`);
      }
      if (
        !input.check ||
        (input.check.expect === undefined &&
          (!input.check.evidence || input.check.evidence.length === 0) &&
          input.check.verify === undefined)
      ) {
        throw new Error('Trial case check must include at least one of expect, evidence, or verify.');
      }
      const validatedVerify =
        input.check.verify !== undefined ? validateTrialVerifySpec(input.check.verify) : undefined;
      if (input.check.evidence !== undefined && input.check.evidence.length > 0) {
        validateEvidenceFieldChecks(input.check.evidence);
        if (!handles.getPort<ArtifactsPort>(ARTIFACTS_PORT)) {
          throw codedError(
            CODE_EVAL_TRIAL_EVIDENCE_UNAVAILABLE,
            'Trial case with evidence checks requires an artifacts provider to be bound.'
          );
        }
      }
      if (trialVerifyUsesArtifactRef(validatedVerify) && !handles.getPort<ArtifactsPort>(ARTIFACTS_PORT)) {
        throw codedError(
          CODE_EVAL_TRIAL_EVIDENCE_UNAVAILABLE,
          'Trial case with check.verify artifact references requires an artifacts provider to be bound.'
        );
      }
      if (input.sourceRunId !== undefined && (typeof input.sourceRunId !== 'string' || input.sourceRunId.trim().length === 0)) {
        throw new Error('Trial case sourceRunId must be a non-empty string when provided.');
      }
      const sourceRunId = input.sourceRunId?.trim();
      await handles.getPort<SecretsPort>(SECRETS_PORT)?.warmTenant?.(ctx);
      const redactedInput: TrialCase['input'] = {
        prompt: redactValue(rt, ctx, input.input.prompt),
        ...(input.input.contextItems !== undefined
          ? { contextItems: redactValue(rt, ctx, input.input.contextItems) }
          : {}),
        ...(input.input.procedureInput !== undefined
          ? { procedureInput: redactValue(rt, ctx, input.input.procedureInput) }
          : {}),
        ...(input.input.outputSchema !== undefined ? { outputSchema: input.input.outputSchema } : {}),
        ...(input.input.workerRole !== undefined ? { workerRole: input.input.workerRole } : {}),
      };
      const redactedCheck: TrialCase['check'] = {
        ...(input.check.expect !== undefined ? { expect: redactValue(rt, ctx, input.check.expect) } : {}),
        ...(input.check.evidence !== undefined && input.check.evidence.length > 0
          ? { evidence: input.check.evidence.map((c) => ({ path: c.path, equals: c.equals })) }
          : {}),
        ...(validatedVerify !== undefined
          ? {
              verify: {
                ...(validatedVerify.prompt !== undefined ? { prompt: redactValue(rt, ctx, validatedVerify.prompt) } : {}),
                ...(validatedVerify.workerRole !== undefined ? { workerRole: validatedVerify.workerRole } : {}),
                procedureInput: redactValue(rt, ctx, validatedVerify.procedureInput),
              },
            }
          : {}),
      };
      const redactedName = redactValue(rt, ctx, input.name.trim());
      const store = handles.storeFor(ctx);
      for (let attempt = 1; ; attempt++) {
        const suiteDoc = await store.get<StoredSuite>(SUITES, suite);
        if (suiteDoc && resolvedSuiteKind(suiteDoc.data) !== 'trial') {
          throw codedError(
            CODE_EVAL_SUITE_NOT_TRIAL,
            `Suite "${suite}" is a replay suite and cannot hold trial cases.`
          );
        }
        if (suiteDoc?.data.locked === true) {
          throw codedError(
            CODE_EVAL_SUITE_LOCKED,
            `Suite "${suite}" is locked and cannot accept new trial cases.`
          );
        }
        const current: StoredSuite = suiteDoc?.data ?? {
          kind: SUITE_KIND,
          suiteKind: 'trial',
          suite,
          cases: 0,
          baselinePassed: 0,
          createdAt: ctx.nowIso(),
        };
        const seq = current.cases + 1;
        const id = `tcase:${suite}:${seq}`;
        const trialCase: TrialCase = {
          id,
          suite,
          seq,
          name: redactedName,
          input: redactedInput,
          check: redactedCheck,
          ...(sourceRunId !== undefined ? { sourceRunId } : {}),
          createdAt: ctx.nowIso(),
          ...(ctx.actorId !== undefined ? { createdBy: ctx.actorId } : {}),
        };
        const nextSuite: StoredSuite = { ...current, cases: seq };
        try {
          await store.commit({
            writes: [
              {
                kind: 'put',
                collection: TRIAL_CASES,
                id,
                data: trialCase as unknown as Record<string, unknown>,
                expectedVersion: 0,
              },
              {
                kind: 'put',
                collection: SUITES,
                id: suite,
                data: nextSuite as unknown as Record<string, unknown>,
                expectedVersion: suiteDoc?.version ?? 0,
              },
            ],
          });
          return trialCase;
        } catch (err) {
          if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
        }
      }
    },

    async configureSuite(ctx, suite, input: ConfigureSuiteInput) {
      if (!SUITE_NAME.test(suite)) {
        throw new Error(`Suite name "${suite}" must be 1-64 letters, digits, ".", "_" or "-".`);
      }
      if (input.kind !== undefined && input.kind !== 'replay' && input.kind !== 'trial') {
        throw new Error(`Suite kind must be "replay" or "trial", got "${String(input.kind)}".`);
      }
      const store = handles.storeFor(ctx);
      for (let attempt = 1; ; attempt++) {
        const suiteDoc = await store.get<StoredSuite>(SUITES, suite);
        if (suiteDoc && input.kind !== undefined && resolvedSuiteKind(suiteDoc.data) !== input.kind) {
          const existingKind = resolvedSuiteKind(suiteDoc.data);
          throw codedError(
            existingKind === 'trial' ? CODE_EVAL_SUITE_IS_TRIAL : CODE_EVAL_SUITE_NOT_TRIAL,
            `Suite "${suite}" is already a "${existingKind}" suite and cannot be changed to "${input.kind}".`
          );
        }
        const current: StoredSuite = suiteDoc?.data ?? {
          kind: SUITE_KIND,
          ...(input.kind !== undefined ? { suiteKind: input.kind } : {}),
          suite,
          cases: 0,
          baselinePassed: 0,
          createdAt: ctx.nowIso(),
        };
        // One-way heldOut: a held-out gating suite can never be flipped back to non-held-out.
        if (current.heldOut === true && input.heldOut === false) {
          throw codedError(
            CODE_EVAL_SUITE_HELD_OUT_IMMUTABLE,
            `Suite "${suite}" is held-out and cannot be unmarked as non-held-out.`
          );
        }
        // One-way locked: a locked suite cannot be unlocked or modified.
        if (current.locked === true) {
          if (input.locked === false) {
            throw codedError(
              CODE_EVAL_SUITE_LOCKED,
              `Suite "${suite}" is locked and cannot be unlocked; create a new versioned suite to refresh benchmarks.`
            );
          }
          const nextDesc = input.description !== undefined ? redactValue(rt, ctx, input.description) : undefined;
          if (
            (input.heldOut !== undefined && input.heldOut !== (current.heldOut === true)) ||
            (nextDesc !== undefined && nextDesc !== current.description)
          ) {
            throw codedError(
              CODE_EVAL_SUITE_LOCKED,
              `Suite "${suite}" is locked and cannot be modified.`
            );
          }
        }
        // review #89: a held-out suite holds only cases chosen for it; one that already has cases
        // (auto-captured from production feedback, say) cannot become held-out.
        if (input.heldOut === true && current.heldOut !== true && current.cases > 0) {
          throw Object.assign(
            new Error(
              `Suite "${suite}" already has ${current.cases} case(s) and cannot become held-out; create a new held-out suite.`
            ),
            { code: 'SUITE_NOT_EMPTY' }
          );
        }
        const next: StoredSuite = {
          ...current,
          ...(input.heldOut !== undefined ? { heldOut: input.heldOut } : {}),
          ...(input.locked === true || current.locked === true ? { locked: true } : {}),
          ...(input.description !== undefined ? { description: redactValue(rt, ctx, input.description) } : {}),
        };
        try {
          await store.commit({
            writes: [
              {
                kind: 'put',
                collection: SUITES,
                id: suite,
                data: next as unknown as Record<string, unknown>,
                expectedVersion: suiteDoc?.version ?? 0,
              },
            ],
          });
          return toSuiteSummary(next);
        } catch (err) {
          if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
        }
      }
    },

    async previewSuiteCost(ctx, suite, options = {}): Promise<EvalCostPreview> {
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
    },

    async scoreSessionSignals(ctx, sessionId): Promise<ImplicitSessionSignalResult> {
      const diagnostics = handles.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT);
      if (!diagnostics) {
        throw new Error('scoreSessionSignals requires diagnostics@1.');
      }
      const tasks = handles.requirePort<TasksPort>(TASKS_PORT);
      const session = await diagnostics.getSession(ctx, sessionId);
      if (!session) {
        return { sessionId, signalsDetected: [], recordedFeedbackIds: [] };
      }
      const summaries = (
        await Promise.all(session.runIds.map((id) => diagnostics.getRun(ctx, id)))
      )
        .filter((s): s is NonNullable<typeof s> => s !== undefined)
        .sort((a, b) => compareText(a.firstEventAt, b.firstEventAt));

      const seenPrompts = new Map<string, string>();
      const detectedMap = new Map<string, { runId: string; reasons: string[]; labels: Set<string> }>();
      const addSignal = (runId: string, reason: string, labels: readonly string[]) => {
        let entry = detectedMap.get(runId);
        if (!entry) {
          entry = { runId, reasons: [], labels: new Set(['implicit']) };
          detectedMap.set(runId, entry);
        }
        if (!entry.reasons.includes(reason)) entry.reasons.push(reason);
        for (const l of labels) entry.labels.add(l);
      };

      for (const summary of summaries) {
        if (summary.status === 'failed' || summary.status === 'blocked_output' || summary.status === 'halted') {
          addSignal(
            summary.runId,
            `Run ended "${summary.status}"${summary.haltCode ? ` (${summary.haltCode})` : ''}.`,
            [summary.category]
          );
        }
        if (summary.taskId) {
          const task = await tasks.getTask(ctx, summary.taskId);
          if (task) {
            const norm = task.prompt.trim().toLowerCase().replace(/\s+/g, ' ');
            const earlierRunId = seenPrompts.get(norm);
            if (earlierRunId !== undefined && earlierRunId !== summary.runId) {
              addSignal(
                earlierRunId,
                'Prompt was repeated later in the same session.',
                ['re-asked-question']
              );
            }
            seenPrompts.set(norm, summary.runId);
          }
        }
      }

      const signalsDetected: Array<{ runId: string; reason: string; labels: readonly string[] }> = [];
      const recordedFeedbackIds: string[] = [];
      for (const entry of detectedMap.values()) {
        const existingFeedback = await diagnostics.listFeedback(ctx, entry.runId);
        if (existingFeedback.some((fb) => fb.source === 'scorer' && fb.labels.includes('implicit'))) {
          continue;
        }
        const reason = entry.reasons.join(' ');
        const labels = [...entry.labels];
        // One implicit signal per run, even when two scorings of the session race (review #94).
        const rec = await diagnostics.recordFeedback(ctx, {
          runId: entry.runId,
          rating: 'down',
          source: 'scorer',
          comment: reason,
          labels,
          dedupeKey: 'implicit-session-signal',
        });
        signalsDetected.push({ runId: entry.runId, reason, labels });
        recordedFeedbackIds.push(rec.id);
      }
      return { sessionId, signalsDetected, recordedFeedbackIds };
    },

    async runSuite(ctx, suite, options = {}) {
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
      const target = options.target;
      const hasShadowTarget = target !== undefined && target.kind !== 'agent_def';
      const shadow: RuntimeContext = hasShadowTarget
        ? { ...ctx, mode: 'shadow', traceId: `${ctx.traceId}:eval:${evalRunId}` }
        : { ...ctx, mode: 'shadow' };

      const store = handles.storeFor(ctx);
      const suiteDocInitial = await store.get<StoredSuite>(SUITES, suite);
      const heldOut = suiteDocInitial?.data.heldOut === true;
      const runState: SuiteRunState = {
        ...(options.agentDefId !== undefined ? { agentDefId: options.agentDefId } : {}),
        ...(options.maxJudgeCostUsd !== undefined ? { maxJudgeCostUsd: options.maxJudgeCostUsd } : {}),
        judgeCallsUsed: 0,
        judgeCostUsed: 0,
        maxJudgeCallCostSeen: 0,
        judgeSkippedCooldown: 0,
      };

      const setShadowTarget = async (id: string | undefined): Promise<void> => {
        if (!hasShadowTarget) return;
        if (target.kind === 'skill') {
          await handles.getPort<SkillsPort>(SKILLS_PORT)?.setShadowSkillOverride?.(shadow, id);
        } else if (target.kind === 'rule_table') {
          await handles.getPort<RulesPort>(RULES_PORT)?.setShadowRuleTableOverride?.(shadow, id);
        } else if (target.kind === 'model_route') {
          await handles.getPort<ModelRouterPort>(MODEL_ROUTER_PORT)?.setShadowRouteOverride?.(shadow, id);
        } else if (target.kind === 'constraint_set') {
          await handles.getPort<ConstraintsPort>(CONSTRAINTS_PORT)?.setShadowConstraintSetOverride?.(shadow, id);
        }
      };

      const results: EvalCaseResult[] = [];
      await setShadowTarget(hasShadowTarget ? target.id : undefined);
      try {
        for (const evalCase of cases) {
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
        await setShadowTarget(undefined);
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
      const report: EvalRunReport = {
        id: evalRunId,
        suite,
        repeats,
        startedAt,
        finishedAt: ctx.nowIso(),
        cases: keptResults,
        passRate: round(passedAttempts / attemptCount),
        passAllRate: round(results.filter((r) => r.passedAll).length / results.length),
        fixed: results.filter((r) => r.verdict === 'fixed').length,
        regressed: results.filter((r) => r.verdict === 'regressed').length,
        heldOut,
        ...(options.agentDefId !== undefined ? { agentDefId: options.agentDefId } : {}),
        ...(options.target !== undefined ? { target: options.target } : {}),
        ...(manifestIds.length > 0 ? { manifestIds } : {}),
        deterministicPassRate,
        ...(scoredPassRate !== undefined ? { scoredPassRate } : {}),
        costSummary,
        costRegressed,
        judgeCalls: runState.judgeCallsUsed,
        judgeSkippedCooldown: runState.judgeSkippedCooldown,
        judgeCostUsd: round(runState.judgeCostUsed),
        unscoredAttempts,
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
        ...(options.agentDefId !== undefined ? { agentDefId: options.agentDefId } : {}),
        ...(options.target !== undefined ? { target: options.target } : {}),
        ...(manifestIds.length > 0 ? { manifestIds } : {}),
        ...(scoredPassRate !== undefined ? { deterministicPassRate, scoredPassRate } : {}),
        ...((hasCostMetrics || costRegressed) ? { costSummary, costRegressed } : {}),
        ...(unscoredAttempts > 0 ? { unscoredAttempts } : {}),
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
    },

    async startTrialRun(ctx, suite, options: StartTrialRunOptions): Promise<EvalRunReport> {
      if ((ctx.mode ?? 'live') !== 'live') {
        throw codedError(
          EVAL_TRIAL_LIVE_ONLY,
          `startTrialRun requires live execution mode, got "${ctx.mode}".`
        );
      }
      const store = handles.storeFor(ctx);
      const suiteDoc = await store.get<StoredSuite>(SUITES, suite);
      if (!suiteDoc || resolvedSuiteKind(suiteDoc.data) !== 'trial') {
        throw codedError(
          CODE_EVAL_SUITE_NOT_TRIAL,
          `Suite "${suite}" is not a trial suite.`
        );
      }
      const cases = await listTrialCases(rt, ctx, suite);
      if (cases.length === 0) {
        throw new Error(`Trial suite "${suite}" has no cases.`);
      }
      const budget = handles.getPort<BudgetPort>(BUDGET_PORT);
      const maxCostUsd = options.limits?.maxCostUsd;
      if (!budget || typeof maxCostUsd !== 'number' || !Number.isFinite(maxCostUsd) || maxCostUsd <= 0) {
        throw codedError(
          CODE_EVAL_TRIAL_BUDGET_REQUIRED,
          'startTrialRun requires a bound budget provider and a positive finite limits.maxCostUsd.'
        );
      }
      if (
        options.limits.maxTokens !== undefined &&
        (typeof options.limits.maxTokens !== 'number' ||
          !Number.isInteger(options.limits.maxTokens) ||
          options.limits.maxTokens <= 0)
      ) {
        throw new Error(`startTrialRun limits.maxTokens must be a positive integer, got ${options.limits.maxTokens}.`);
      }
      if (
        options.limits.maxSteps !== undefined &&
        (typeof options.limits.maxSteps !== 'number' ||
          !Number.isInteger(options.limits.maxSteps) ||
          options.limits.maxSteps <= 0)
      ) {
        throw new Error(`startTrialRun limits.maxSteps must be a positive integer, got ${options.limits.maxSteps}.`);
      }
      if (
        cases.some((c) => (c.check.evidence?.length ?? 0) > 0 || trialVerifyUsesArtifactRef(c.check.verify)) &&
        !handles.getPort<ArtifactsPort>(ARTIFACTS_PORT)
      ) {
        throw codedError(
          CODE_EVAL_TRIAL_EVIDENCE_UNAVAILABLE,
          `Trial suite "${suite}" contains evidence or verification artifact checks, which require a bound artifacts provider.`
        );
      }
      if (options.pairWith === undefined && options.pairWithTarget === undefined) {
        const ratioCase = cases.find(
          (c) =>
            c.check.expect?.maxCostRatio !== undefined || c.check.expect?.maxTokenRatio !== undefined
        );
        if (ratioCase) {
          throw new Error(
            `Trial case "${ratioCase.id}" specifies maxCostRatio/maxTokenRatio, which requires pairWith or pairWithTarget.`
          );
        }
      }
      /** Validates `ref` and, when its port is bound, that the version exists; returns its logical name. */
      const verifyTargetExists = async (ref: EvalTargetRef, label: string): Promise<string | undefined> => {
        if (
          !ref ||
          typeof ref !== 'object' ||
          (ref.kind !== 'agent_def' &&
            ref.kind !== 'skill' &&
            ref.kind !== 'rule_table' &&
            ref.kind !== 'model_route' &&
            ref.kind !== 'constraint_set') ||
          typeof ref.id !== 'string' ||
          ref.id.trim().length === 0
        ) {
          throw new Error(`startTrialRun ${label} must carry a valid target kind and non-empty id.`);
        }
        const notFound = (): Error =>
          codedError(CODE_TRIAL_TARGET_NOT_FOUND, `Trial ${label} ${ref.kind} "${ref.id}" was not found.`);
        if (ref.kind === 'skill') {
          const skills = handles.getPort<SkillsPort>(SKILLS_PORT);
          if (!skills) return undefined;
          const found = await skills.getSkill(ctx, ref.id);
          if (!found) throw notFound();
          return found.name;
        }
        if (ref.kind === 'rule_table') {
          const rules = handles.getPort<RulesPort>(RULES_PORT);
          if (!rules) return undefined;
          const found = await rules.getRuleTable(ctx, ref.id);
          if (!found) throw notFound();
          return found.name;
        }
        if (ref.kind === 'model_route') {
          const router = handles.getPort<ModelRouterPort>(MODEL_ROUTER_PORT);
          if (!router?.getRouteVersion) return undefined;
          const found = await router.getRouteVersion(ctx, ref.id);
          if (!found) throw notFound();
          return found.name;
        }
        if (ref.kind === 'constraint_set') {
          const constraints = handles.getPort<ConstraintsPort>(CONSTRAINTS_PORT);
          if (!constraints) return undefined;
          const found = await constraints.getConstraintSet(ctx, ref.id);
          if (!found) throw notFound();
          return found.name;
        }
        return undefined;
      };
      const targetName = options.target !== undefined ? await verifyTargetExists(options.target, 'target') : undefined;
      if (options.pairWithTarget !== undefined) {
        // A paired baseline must be another version of the very target under trial; agent definitions
        // pair through `pairWith`, which the agent pin already carries.
        if (options.target === undefined) {
          throw new Error('startTrialRun pairWithTarget requires target.');
        }
        if (options.pairWithTarget.kind === 'agent_def') {
          throw new Error('startTrialRun pairWithTarget cannot be an agent_def; pair agent definitions with pairWith.');
        }
        if (options.pairWithTarget.kind !== options.target.kind) {
          throw new Error(
            `startTrialRun pairWithTarget kind "${options.pairWithTarget.kind}" must match target kind "${options.target.kind}".`
          );
        }
        if (options.pairWithTarget.id === options.target.id) {
          throw new Error('startTrialRun pairWithTarget must name a different version than target.');
        }
        const baselineName = await verifyTargetExists(options.pairWithTarget, 'pairWithTarget');
        if (targetName !== undefined && baselineName !== undefined && targetName !== baselineName) {
          throw new Error(
            `startTrialRun pairWithTarget "${options.pairWithTarget.id}" is a version of "${baselineName}", not of "${targetName}".`
          );
        }
      }
      const rawRepeats = options.repeats ?? 1;
      if (typeof rawRepeats !== 'number' || !Number.isFinite(rawRepeats) || rawRepeats < 1) {
        throw new Error(`startTrialRun repeats must be a positive finite number, got ${rawRepeats}.`);
      }
      const repeats = Math.min(Math.max(1, Math.floor(rawRepeats)), maxRepeats);
      const rawDeadlineMs = options.deadlineMs ?? trialDeadlineMs;
      if (typeof rawDeadlineMs !== 'number' || !Number.isFinite(rawDeadlineMs) || rawDeadlineMs < 1000) {
        throw new Error(`startTrialRun deadlineMs must be >= 1000, got ${rawDeadlineMs}.`);
      }
      const deadlineMs = Math.floor(rawDeadlineMs);
      const ratioThreshold = options.costIncreaseThresholdRatio ?? costRegressionRatio;
      if (typeof ratioThreshold !== 'number' || !Number.isFinite(ratioThreshold) || ratioThreshold < 1) {
        throw new Error(`costIncreaseThresholdRatio must be >= 1, got ${ratioThreshold}.`);
      }

      const evalRunId = ctx.nextId('evalrun');
      const budgetScopeId = `eval:${evalRunId}`;
      const startedMs = ctx.nowMs();
      const startedAt = ctx.nowIso();
      const deadlineAt = new Date(startedMs + deadlineMs).toISOString();
      const paired = options.pairWith !== undefined || options.pairWithTarget !== undefined;
      const slots: TrialSlot[] = [];
      for (const trialCase of cases) {
        for (let attempt = 1; attempt <= repeats; attempt++) {
          const hasVerify = trialCase.check.verify !== undefined;
          slots.push({
            caseId: trialCase.id,
            attempt,
            arm: 'candidate',
            taskId: `trial_${stableHash([evalRunId, trialCase.id, attempt, 'candidate'])}`,
            ...(hasVerify
              ? { verifyTaskId: `trialv_${stableHash([evalRunId, trialCase.id, attempt, 'candidate'])}` }
              : {}),
            ...(options.agentDefId !== undefined ? { agentDefId: options.agentDefId } : {}),
            ...(options.target !== undefined ? { target: options.target } : {}),
          });
          if (paired) {
            slots.push({
              caseId: trialCase.id,
              attempt,
              arm: 'baseline',
              taskId: `trial_${stableHash([evalRunId, trialCase.id, attempt, 'baseline'])}`,
              ...(hasVerify
                ? { verifyTaskId: `trialv_${stableHash([evalRunId, trialCase.id, attempt, 'baseline'])}` }
                : {}),
              ...(options.pairWith !== undefined
                ? { agentDefId: options.pairWith }
                : options.agentDefId !== undefined
                  ? { agentDefId: options.agentDefId }
                  : {}),
              ...(options.pairWithTarget !== undefined ? { target: options.pairWithTarget } : {}),
            });
          }
        }
      }

      const tasks = handles.requirePort<TasksPort>(TASKS_PORT);
      const casesById = new Map(cases.map((c) => [c.id, c]));
      // Validate every primary and verification task input before mutating the budget ledger or run document.
      for (const slot of slots) {
        const trialCase = casesById.get(slot.caseId)!;
        await tasks.checkCreateTask(ctx, {
          id: slot.taskId,
          prompt: trialCase.input.prompt,
          ...(trialCase.input.contextItems !== undefined ? { contextItems: trialCase.input.contextItems } : {}),
          ...(trialCase.input.procedureInput !== undefined
            ? { procedureInput: trialCase.input.procedureInput }
            : {}),
          ...(trialCase.input.outputSchema !== undefined ? { outputSchema: trialCase.input.outputSchema } : {}),
          workerRole: trialCase.input.workerRole ?? trialRole,
          scopeId: budgetScopeId,
          ...(slot.agentDefId !== undefined ? { agentDefId: slot.agentDefId } : {}),
          evalTrial: {
            evalRunId,
            caseId: trialCase.id,
            attempt: slot.attempt,
            ...(paired ? { arm: slot.arm } : {}),
            ...(slot.target !== undefined ? { target: slot.target } : {}),
          },
        });
        if (trialCase.check.verify !== undefined && slot.verifyTaskId !== undefined) {
          await tasks.checkCreateTask(ctx, {
            id: slot.verifyTaskId,
            prompt: trialCase.check.verify.prompt ?? `Verify trial case "${trialCase.name}"`,
            procedureInput: placeholderTrialVerifyInput(trialCase.check.verify.procedureInput),
            workerRole: trialCase.check.verify.workerRole ?? verifyRole,
            scopeId: budgetScopeId,
            evalTrial: {
              evalRunId,
              caseId: trialCase.id,
              attempt: slot.attempt,
              ...(paired ? { arm: slot.arm } : {}),
            },
          });
        }
      }

      await budget.setScopeBudget(ctx, budgetScopeId, {
        maxCostUsd,
        ...(options.limits.maxTokens !== undefined ? { maxTokens: options.limits.maxTokens } : {}),
        ...(options.limits.maxSteps !== undefined ? { maxSteps: options.limits.maxSteps } : {}),
      });

      const initialDoc: StoredTrialRun = {
        id: evalRunId,
        suite,
        state: 'running',
        trial: true,
        repeats,
        startedAt,
        finishedAt: startedAt,
        deadlineAt,
        budgetScopeId,
        budgetBound: false,
        ...(options.pairWith !== undefined ? { baselineAgentDefId: options.pairWith } : {}),
        ...(options.pairWithTarget !== undefined ? { baselineTarget: options.pairWithTarget } : {}),
        cases: [],
        passRate: 0,
        passAllRate: 0,
        fixed: 0,
        regressed: 0,
        ...(suiteDoc.data.heldOut === true ? { heldOut: true } : {}),
        ...(options.agentDefId !== undefined ? { agentDefId: options.agentDefId } : {}),
        ...(options.target !== undefined ? { target: options.target } : {}),
        _trial: {
          cases,
          slots,
          keepContent: captureAllows(captureOf(ctx), 'content'),
          ratioThreshold,
          paired,
          ...(options.maxJudgeCostUsd !== undefined ? { maxJudgeCostUsd: options.maxJudgeCostUsd } : {}),
          judgeCallsUsed: 0,
          judgeCostUsed: 0,
          maxJudgeCallCostSeen: 0,
          judgeSkippedCooldown: 0,
        },
      };

      await store.commit({
        writes: [
          {
            kind: 'put',
            collection: RUNS,
            id: evalRunId,
            data: initialDoc as unknown as Record<string, unknown>,
            expectedVersion: 0,
          },
        ],
      });

      const scheduler = handles.getPort<SchedulerPort>(SCHEDULER_PORT);
      if (scheduler) {
        await scheduler.scheduleTimer(ctx, {
          id: trialDeadlineTimerId(evalRunId),
          dueAtMs: startedMs + deadlineMs,
          purpose: trialDeadlineTimerId(evalRunId),
        });
      }

      for (const slot of slots) {
        const trialCase = casesById.get(slot.caseId)!;
        try {
          await tasks.createTask(ctx, {
            id: slot.taskId,
            prompt: trialCase.input.prompt,
            ...(trialCase.input.contextItems !== undefined
              ? { contextItems: trialCase.input.contextItems }
              : {}),
            ...(trialCase.input.procedureInput !== undefined
              ? { procedureInput: trialCase.input.procedureInput }
              : {}),
            ...(trialCase.input.outputSchema !== undefined
              ? { outputSchema: trialCase.input.outputSchema }
              : {}),
            workerRole: trialCase.input.workerRole ?? trialRole,
            scopeId: budgetScopeId,
            ...(slot.agentDefId !== undefined ? { agentDefId: slot.agentDefId } : {}),
            evalTrial: {
              evalRunId,
              caseId: trialCase.id,
              attempt: slot.attempt,
              ...(paired ? { arm: slot.arm } : {}),
              ...(slot.target !== undefined ? { target: slot.target } : {}),
            },
          });
        } catch (err) {
          if (!isCasConflict(err)) throw err;
        }
      }

      return stripTrialInternal(initialDoc);
    },

    async cancelTrialRun(ctx, evalRunId): Promise<EvalRunReport> {
      const closed = await closeOpenTrialRun(rt, ctx, evalRunId, CODE_EVAL_TRIAL_CANCELLED, 'cancelled');
      if (!closed) {
        throw codedError(RUN_NOT_FOUND, `No eval run found with id "${evalRunId}".`);
      }
      return closed;
    },

    async getReport(ctx, evalRunId) {
      const doc = (await handles.storeFor(ctx).get<StoredTrialRun>(RUNS, evalRunId))?.data;
      if (!doc) return undefined;
      if (
        doc.state === 'running' &&
        doc.deadlineAt !== undefined &&
        ctx.nowMs() >= Date.parse(doc.deadlineAt)
      ) {
        return closeOpenTrialRun(rt, ctx, evalRunId, CODE_EVAL_TRIAL_DEADLINE, 'completed');
      }
      return stripTrialInternal(doc);
    },

    async pruneRecordings(ctx, options = {}) {
      if (options.beforeIso !== undefined && options.olderThanDays !== undefined) {
        throw new Error('pruneRecordings accepts either olderThanDays or beforeIso, not both.');
      }
      let before: string;
      if (options.beforeIso !== undefined) {
        const parsed = Date.parse(options.beforeIso);
        if (!Number.isFinite(parsed)) throw new Error(`Invalid beforeIso timestamp: "${options.beforeIso}".`);
        before = new Date(parsed).toISOString();
      } else {
        const days = options.olderThanDays ?? recordingRetentionDays;
        if (!Number.isFinite(days) || days < 0) throw new Error(`olderThanDays must be a non-negative number, got ${days}.`);
        before = new Date(ctx.nowMs() - days * DAY_MS).toISOString();
      }
      const store = handles.storeFor(ctx);
      const docs = await store.query<StoredRecording>(RECORDINGS, { index: 'by_kind', values: [RECORDING_KIND] });
      let removed = 0;
      for (const doc of docs) {
        if ((doc.data.updatedAt ?? '') >= before) continue;
        try {
          await store.commit({ writes: [{ kind: 'delete', collection: RECORDINGS, id: doc.id, expectedVersion: doc.version }] });
          removed++;
        } catch (err) {
          // A call was appended meanwhile: the recording is in use again, so it stays.
          if (!isCasConflict(err)) throw err;
        }
      }
      return { removed, kept: docs.length - removed, before };
    },
  };
  return port;
}
