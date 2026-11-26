import { ARTIFACTS_CONTRACT, ARTIFACTS_PORT, type ArtifactsPort } from '@nsym/contract-artifacts';
import { BUDGET_CONTRACT, BUDGET_PORT, type BudgetPort } from '@nsym/contract-budget';
import { CONSTRAINTS_CONTRACT, CONSTRAINTS_PORT, type ConstraintsPort } from '@nsym/contract-constraints';
import {
  DIAGNOSTICS_CONTRACT,
  DIAGNOSTICS_EVENTS,
  DIAGNOSTICS_PORT,
  EVENT_FEEDBACK_RECORDED,
  type DiagnosticsPort,
  type FeedbackRecordedPayload,
} from '@nsym/contract-diagnostics';
import {
  CODE_EVAL_SUITE_HELD_OUT_IMMUTABLE,
  CODE_EVAL_SUITE_IS_TRIAL,
  CODE_EVAL_SUITE_LOCKED,
  CODE_EVAL_SUITE_NOT_TRIAL,
  CODE_EVAL_TRIAL_BUDGET_REQUIRED,
  CODE_EVAL_TRIAL_CANCELLED,
  CODE_EVAL_TRIAL_DEADLINE,
  CODE_EVAL_TRIAL_EVIDENCE_UNAVAILABLE,
  CODE_EVAL_TRIAL_NOT_CAPTURABLE,
  CODE_EVAL_TRIAL_NOT_STARTED,
  CODE_EVAL_TRIAL_PARKED,
  EVAL_CAPTURE_NOT_ALLOWED,
  EVALS_CONTRACT,
  EVALS_EVENTS,
  EVALS_PORT,
  EVENT_EVAL_COMPLETED,
  type CaptureCaseInput,
  type ConfigureSuiteInput,
  type CreateTrialCaseInput,
  type EvalAttempt,
  type EvalCase,
  type EvalCaseResult,
  type EvalCompletedPayload,
  type EvalCostComparison,
  type EvalCostPreview,
  type EvalExpectation,
  type EvalOutcome,
  type EvalRunReport,
  type EvalRunState,
  type EvalScorerResult,
  type EvalsPort,
  type EvalSuiteKind,
  type EvalSuiteSummary,
  type EvalTargetRef,
  type EvalVerdict,
  type ImplicitSessionSignalResult,
  type RecordedToolCall,
  type RunSuiteOptions,
  type StartTrialRunOptions,
  type TrialCase,
} from '@nsym/contract-evals';
import {
  CONTEXT_KIND_TOOL_OUTPUT,
  EXECUTOR_POINTS,
  POINT_CONTEXT_BUILD,
  toolContextSource,
  type ContextBuildInput,
} from '@nsym/contract-executor';
import { MODEL_CONTRACT, MODEL_PORT, type ModelEngine } from '@nsym/contract-model';
import { MODEL_ROUTER_CONTRACT, MODEL_ROUTER_PORT, type ModelRouterPort } from '@nsym/contract-model-router';
import { RULES_CONTRACT, RULES_PORT, type RulesPort } from '@nsym/contract-rules';
import {
  SCHEDULER_CONTRACT,
  SCHEDULER_PORT,
  TIMER_SIGNAL_KIND,
  type SchedulerPort,
} from '@nsym/contract-scheduler';
import { SKILLS_CONTRACT, SKILLS_PORT, type SkillsPort } from '@nsym/contract-skills';
import { SECRETS_CONTRACT, SECRETS_PORT, type SecretsPort } from '@nsym/contract-secrets';
import {
  CODE_TRIAL_TARGET_NOT_FOUND,
  EVENT_SIGNAL_RESOLVED,
  EVENT_TASK_CHANGED,
  isTerminalTaskStatus,
  TASKS_CONTRACT,
  TASKS_EVENTS,
  TASKS_PORT,
  WORKER_ROLE_RE,
  type RunRecord,
  type SignalResolvedPayload,
  type TaskChangedPayload,
  type TaskRecord,
  type TasksPort,
} from '@nsym/contract-tasks';
import {
  TOOLS_POINTS,
  type ActionExecuteInput,
  type ActionExecuteOutput,
  type ToolInvocationResult,
} from '@nsym/contract-tools';
import {
  compareText,
  captureAllows,
  captureOf,
  narrowestCapture,
  stableHash,
  stableJson,
  StoreError,
  type ContextItem,
  type KitDefinition,
  type KitManifest,
  type RuntimeContext,
} from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };
import {
  compareEvalCosts,
  evaluateAnswerScorer,
  scoreExact,
  scoreRule,
  scoreTokenOverlap,
  scoreWithModelJudge,
  type ModelJudgeInput,
} from './scorers.js';
import {
  checkTrustedTrialEvidence,
  evalRunIdFromDeadlineTimer,
  finalizeTrialRun,
  placeholderTrialVerifyInput,
  resolveTrialVerifyInput,
  stripTrialInternal,
  trialDeadlineTimerId,
  trialVerifyUsesArtifactRef,
  validateEvidenceFieldChecks,
  validateTrialVerifySpec,
  type StoredTrialRun,
  type TrialRunInternalState,
  type TrialSlot,
} from './trials.js';
import {
  checkErrorsHandled,
  checkGroundedNumbers,
  extractNumericClaims,
  flattenSourceText,
  runDeterministicTurnChecks,
  type TurnCheckInput,
} from './turn-checks.js';

export {
  checkErrorsHandled,
  checkGroundedNumbers,
  compareEvalCosts,
  evaluateAnswerScorer,
  extractNumericClaims,
  flattenSourceText,
  runDeterministicTurnChecks,
  scoreExact,
  scoreRule,
  scoreTokenOverlap,
  scoreWithModelJudge,
  type ModelJudgeInput,
  type TurnCheckInput,
};

export const EVALS_KIT: KitManifest = kitJson as KitManifest;

const SUITES = 'eval_suites';
const CASES = 'eval_cases';
const TRIAL_CASES = 'eval_trial_cases';
const RUNS = 'eval_runs';
const BINDINGS = 'eval_bindings';
/** One document per live run (keyed by run id): the tool executions recorded while it ran. */
const RECORDINGS = 'eval_recordings';
const SUITE_KIND = 'suite';
const SUITE_NAME = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_ERROR_CHARS = 300;
const MAX_CAS_ATTEMPTS = 5;

/** Error codes callers (and the auto-capture handler) can tell apart. */
const CASE_EXISTS = 'EVAL_CASE_EXISTS';
const SUITE_HELD_OUT_MISMATCH = 'SUITE_HELD_OUT_MISMATCH';
const RUN_NOT_FOUND = 'EVAL_RUN_NOT_FOUND';
const EVAL_TRIAL_LIVE_ONLY = 'EVAL_TRIAL_LIVE_ONLY';

interface StoredSuite {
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

function resolvedSuiteKind(suite: StoredSuite | undefined): EvalSuiteKind {
  return suite?.suiteKind ?? 'replay';
}

/** Ties a replay task to the case whose recording answers its tool calls. */
interface EvalBinding {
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
interface StoredRecording {
  /** Every recording carries this, so one index lists them all (for pruning). */
  kind?: typeof RECORDING_KIND;
  runId: string;
  taskId?: string;
  calls: RecordedToolCall[];
  /** When the last call was appended. */
  updatedAt?: string;
}

const RECORDING_KIND = 'recording';
const DAY_MS = 24 * 60 * 60 * 1000;

function codedError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

function isCasConflict(err: unknown): boolean {
  return err instanceof StoreError && err.code === 'CAS_CONFLICT';
}

function round(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

export interface ScoreOutcomeContext {
  readonly prompt?: string;
  readonly contextItems?: readonly ContextItem[];
  readonly recordedTools?: readonly RecordedToolCall[];
  readonly baseline?: EvalOutcome;
}

/** Each expectation the outcome misses, in a sentence. Empty means the outcome passes. */
export function scoreOutcome(
  expect: EvalExpectation,
  outcome: EvalOutcome,
  context?: ScoreOutcomeContext
): string[] {
  const failures: string[] = [];
  const output = outcome.output ?? '';
  if (expect.status !== undefined && outcome.status !== expect.status) {
    failures.push(`ended "${outcome.status}"${outcome.haltCode ? ` (${outcome.haltCode})` : ''}, expected "${expect.status}"`);
  }
  for (const text of expect.outputIncludes ?? []) {
    if (!output.includes(text)) failures.push(`answer does not contain "${text}"`);
  }
  for (const text of expect.outputExcludes ?? []) {
    if (output.includes(text)) failures.push(`answer contains "${text}"`);
  }
  if (outcome.haltCode !== undefined && (expect.forbidHaltCodes ?? []).includes(outcome.haltCode)) {
    failures.push(`halted with forbidden code ${outcome.haltCode}`);
  }
  if (expect.maxSteps !== undefined && outcome.steps > expect.maxSteps) {
    failures.push(`took ${outcome.steps} steps, at most ${expect.maxSteps} allowed`);
  }
  if (expect.maxCostUsd !== undefined && outcome.costUsd !== undefined && outcome.costUsd > expect.maxCostUsd) {
    failures.push(`cost $${outcome.costUsd} exceeds maxCostUsd $${expect.maxCostUsd}`);
  }
  if (
    expect.maxCostRatio !== undefined &&
    context?.baseline?.costUsd !== undefined &&
    context.baseline.costUsd > 0 &&
    outcome.costUsd !== undefined &&
    outcome.costUsd / context.baseline.costUsd > expect.maxCostRatio
  ) {
    failures.push(`cost ratio ${round(outcome.costUsd / context.baseline.costUsd)}x exceeds maxCostRatio ${expect.maxCostRatio}x`);
  }
  const baseTokens =
    context?.baseline !== undefined && (context.baseline.inputTokens !== undefined || context.baseline.outputTokens !== undefined)
      ? (context.baseline.inputTokens ?? 0) + (context.baseline.outputTokens ?? 0)
      : undefined;
  const candTokens =
    outcome.inputTokens !== undefined || outcome.outputTokens !== undefined
      ? (outcome.inputTokens ?? 0) + (outcome.outputTokens ?? 0)
      : undefined;
  if (
    expect.maxTokenRatio !== undefined &&
    baseTokens !== undefined &&
    baseTokens > 0 &&
    candTokens !== undefined &&
    candTokens / baseTokens > expect.maxTokenRatio
  ) {
    failures.push(`token ratio ${round(candTokens / baseTokens)}x exceeds maxTokenRatio ${expect.maxTokenRatio}x`);
  }
  if (expect.requireGroundedNumbers !== undefined && expect.requireGroundedNumbers !== false) {
    const minRatio = typeof expect.requireGroundedNumbers === 'number' ? expect.requireGroundedNumbers : undefined;
    const sources: unknown[] = [
      ...(context?.prompt !== undefined ? [context.prompt] : []),
      ...(context?.contextItems ?? []).map((item) => item.content),
      ...(context?.recordedTools ?? [])
        .filter((t) => t.status === 'ok' && t.data !== undefined)
        .map((t) => t.data),
    ];
    const check = checkGroundedNumbers(output, sources, minRatio !== undefined ? { minRatio } : {});
    if (check.status === 'fail') failures.push(`grounded_numbers: ${check.note}`);
  }
  if (expect.requireErrorsHandled === true) {
    const check = checkErrorsHandled(output, context?.recordedTools ?? []);
    if (check.status === 'fail') failures.push(`errors_handled: ${check.note}`);
  }
  return failures;
}

function verdictOf(baselinePassed: boolean, passedAll: boolean): EvalVerdict {
  if (baselinePassed) return passedAll ? 'pass' : 'regressed';
  return passedAll ? 'fixed' : 'fail';
}

function outcomeOf(task: TaskRecord, run: RunRecord | undefined): EvalOutcome {
  // The same choice auto-capture makes for the rejected answer: an empty text falls back to the
  // structured output, so a baseline rated down fails its own case.
  const output =
    task.output !== undefined && task.output.trim() !== ''
      ? task.output
      : task.structuredOutput !== undefined
        ? JSON.stringify(task.structuredOutput)
        : task.output;
  const cp = run?.checkpoint;
  const usage = cp?.usage;
  return {
    status: task.status,
    ...(task.haltCode !== undefined ? { haltCode: task.haltCode } : {}),
    ...(output !== undefined ? { output } : {}),
    steps: cp?.step ?? 0,
    ...(usage !== undefined
      ? {
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          costUsd: usage.costUsd,
          modelCalls: usage.modelCalls,
        }
      : {}),
    ...(cp?.manifestId !== undefined ? { manifestId: cp.manifestId } : {}),
    ...(cp?.agentDefId !== undefined ? { agentDefId: cp.agentDefId } : {}),
  };
}

export const evalsKit: KitDefinition = {
  manifest: EVALS_KIT,
  contracts: {
    ports: [
      EVALS_CONTRACT,
      TASKS_CONTRACT,
      SECRETS_CONTRACT,
      DIAGNOSTICS_CONTRACT,
      MODEL_CONTRACT,
      BUDGET_CONTRACT,
      ARTIFACTS_CONTRACT,
      SCHEDULER_CONTRACT,
      SKILLS_CONTRACT,
      RULES_CONTRACT,
      MODEL_ROUTER_CONTRACT,
      CONSTRAINTS_CONTRACT,
    ],
    points: [...TOOLS_POINTS, ...EXECUTOR_POINTS],
    events: [...EVALS_EVENTS, ...DIAGNOSTICS_EVENTS, ...TASKS_EVENTS],
  },
  create(handles, config) {
    const autoCaptureSuite = config.autoCaptureSuite as string;
    if (autoCaptureSuite !== '' && !SUITE_NAME.test(autoCaptureSuite)) {
      throw new Error(`evals autoCaptureSuite "${autoCaptureSuite}" must be empty or match ${SUITE_NAME}.`);
    }
    const maxRepeats = config.maxRepeats as number;
    const liveReadsOnMiss = config.liveReadsOnMiss as boolean;
    const recordLiveCalls = config.recordLiveCalls as boolean;
    const recordingRetentionDays = config.recordingRetentionDays as number;
    const judgeCooldownMs = config.judgeCooldownMs as number;
    const maxJudgeCallsPerRun = config.maxJudgeCallsPerRun as number;
    const judgeEstimatedCostPerCallUsd = config.judgeEstimatedCostPerCallUsd as number;
    const costRegressionRatio = config.costRegressionRatio as number;
    const autoCaptureScorerFeedback = config.autoCaptureScorerFeedback as boolean;
    const trialRole = (config.trialRole as string | undefined) ?? 'eval';
    if (!WORKER_ROLE_RE.test(trialRole)) {
      throw new Error(`evals trialRole "${trialRole}" must match ${WORKER_ROLE_RE}.`);
    }
    const verifyRole = (config.verifyRole as string | undefined) ?? 'verifier';
    if (!WORKER_ROLE_RE.test(verifyRole)) {
      throw new Error(`evals verifyRole "${verifyRole}" must match ${WORKER_ROLE_RE}.`);
    }
    const trialDeadlineMs = (config.trialDeadlineMs as number | undefined) ?? 3_600_000;
    const judgeCache = new Map<string, { atMs: number; answerHash: string; result: EvalScorerResult }>();
    /** Serializes per-run recording appends in-process so parallel tool batches never drop or race entries. */
    const recordingQueues = new Map<string, Promise<void>>();

    const redact = (ctx: RuntimeContext, text: string): string => {
      const secrets = handles.getPort<SecretsPort>(SECRETS_PORT);
      return (secrets ? secrets.redactText(ctx, text) : text).slice(0, MAX_ERROR_CHARS);
    };
    const redactValue = <T>(ctx: RuntimeContext, value: T): T => {
      const secrets = handles.getPort<SecretsPort>(SECRETS_PORT);
      return secrets ? secrets.redactValue(ctx, value) : value;
    };
    /** An outcome as a case or report keeps it: the answer redacted. */
    const redactOutcome = (ctx: RuntimeContext, outcome: EvalOutcome): EvalOutcome =>
      outcome.output !== undefined ? { ...outcome, output: redactValue(ctx, outcome.output) } : outcome;

    /** The case a replay task is bound to; a task bound to one is a replay whatever context resumes it. */
    const bindingFor = async (ctx: RuntimeContext): Promise<EvalBinding | undefined> =>
      ctx.taskId === undefined ? undefined : (await handles.storeFor(ctx).get<EvalBinding>(BINDINGS, ctx.taskId))?.data;

    /**
     * What the model is shown of one tool result: the result as the executor hands it to the
     * `context.build` filters (secret redaction, tenant isolation and DLP, taint), or `undefined` when
     * a filter dropped it. A recording keeps no more than this, so a case never holds data the run's
     * model was kept from (another tenant's, for one).
     */
    const asModelSees = async (
      ctx: RuntimeContext,
      input: ActionExecuteInput,
      result: ToolInvocationResult
    ): Promise<ToolInvocationResult | undefined> => {
      const id = `recorded:${input.toolName}`;
      const source = toolContextSource(input.toolName);
      const item: ContextItem = {
        id,
        source,
        tenantId: ctx.tenantId,
        kind: CONTEXT_KIND_TOOL_OUTPUT,
        content: result,
        tainted: result.untrusted === true,
      };
      const buildInput: ContextBuildInput = {
        ...(ctx.taskId !== undefined ? { taskId: ctx.taskId } : {}),
        ...(input.goalId !== undefined ? { goalId: input.goalId } : {}),
        toolResult: { callId: id, toolName: input.toolName },
      };
      const filtered = await handles.runContextFilters(POINT_CONTEXT_BUILD, ctx, buildInput, [item]);
      const survived = filtered.find((fi) => fi.id === id && fi.kind === CONTEXT_KIND_TOOL_OUTPUT && fi.source === source);
      const content = survived?.content;
      return content !== null && typeof content === 'object' && !Array.isArray(content)
        ? (content as ToolInvocationResult)
        : undefined;
    };

    /** The tool executions recorded for a live run (empty when nothing was recorded). */
    const recordedToolCalls = async (ctx: RuntimeContext, runId: string): Promise<RecordedToolCall[]> =>
      [...((await handles.storeFor(ctx).get<StoredRecording>(RECORDINGS, runId))?.data.calls ?? [])];

    /** Appends one execution to its run's recording, serialized per run within the process. */
    const appendRecording = async (ctx: RuntimeContext, runId: string, call: RecordedToolCall): Promise<void> => {
      const prev = recordingQueues.get(runId) ?? Promise.resolve();
      const write = prev.catch(() => undefined).then(async () => {
        const store = handles.storeFor(ctx);
        for (let attempt = 1; ; attempt++) {
          const existing = await store.get<StoredRecording>(RECORDINGS, runId);
          const next: StoredRecording = {
            kind: RECORDING_KIND,
            runId,
            ...(ctx.taskId !== undefined ? { taskId: ctx.taskId } : {}),
            calls: [...(existing?.data.calls ?? []), call],
            updatedAt: ctx.nowIso(),
          };
          try {
            await store.commit({
              writes: [
                {
                  kind: 'put',
                  collection: RECORDINGS,
                  id: runId,
                  data: next as unknown as Record<string, unknown>,
                  expectedVersion: existing?.version ?? 0,
                },
              ],
            });
            return;
          } catch (err) {
            if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
          }
        }
      });
      recordingQueues.set(runId, write);
      try {
        await write;
      } finally {
        if (recordingQueues.get(runId) === write) {
          recordingQueues.delete(runId);
        }
      }
    };

    const listCases = async (ctx: RuntimeContext, suite: string): Promise<EvalCase[]> => {
      const docs = await handles.storeFor(ctx).query<EvalCase>(CASES, { index: 'by_suite', values: [suite] });
      return docs.map((d) => d.data).sort((a, b) => a.seq - b.seq);
    };

    const captureCase = async (ctx: RuntimeContext, input: CaptureCaseInput): Promise<EvalCase> => {
      if (!SUITE_NAME.test(input.suite)) {
        throw new Error(`Suite name "${input.suite}" must be 1-64 letters, digits, ".", "_" or "-".`);
      }
      const tasks = handles.requirePort<TasksPort>(TASKS_PORT);
      const run =
        input.runId !== undefined
          ? await tasks.getRun(ctx, input.runId)
          : input.taskId !== undefined
            ? await tasks.getLatestRunForTask(ctx, input.taskId)
            : undefined;
      const task = run ? await tasks.getTask(ctx, run.taskId) : undefined;
      if (!run || !task) {
        throw codedError(RUN_NOT_FOUND, `No recorded run for ${input.runId !== undefined ? `run "${input.runId}"` : `task "${input.taskId ?? ''}"`}.`);
      }
      if (task.evalTrial !== undefined) {
        throw codedError(
          CODE_EVAL_TRIAL_NOT_CAPTURABLE,
          `Run "${run.id}" belongs to sandbox trial "${task.evalTrial.evalRunId}" and cannot be captured as a replay case.`
        );
      }
      // A case keeps the run's prompt and answer: content, which only work captured at `content` may keep.
      const capture = narrowestCapture(captureOf(ctx), task.capture);
      if (!captureAllows(capture, 'content')) {
        throw codedError(
          EVAL_CAPTURE_NOT_ALLOWED,
          `Run "${run.id}" may not be kept as a case: its capture is "${capture}", and a case keeps the run's prompt and answer (content).`
        );
      }

      // Content the case keeps (prompt, context items, answer, expected text) is redacted like the
      // recorded tool data, and the baseline is scored on what is kept, as every replay is.
      const prompt = redactValue(ctx, task.prompt);
      const contextItems = redactValue(ctx, task.contextItems);
      const baseline = redactOutcome(ctx, outcomeOf(task, run));
      const expect: EvalExpectation = redactValue(ctx, {
        status: 'completed',
        ...(baseline.haltCode !== undefined ? { forbidHaltCodes: [baseline.haltCode] } : {}),
        ...input.expect,
      });
      const recordedTools = await recordedToolCalls(ctx, run.id);
      const baselineDetFailures = scoreOutcome(expect, baseline, { prompt, contextItems, recordedTools });
      let baselineScorerOk = true;
      if (expect.scorer?.kind !== 'model-judge' && (expect.scorer !== undefined || expect.correction !== undefined)) {
        const scorerRes = await evaluateAnswerScorer(ctx, { prompt, answer: baseline.output ?? '', expect });
        if (scorerRes) baselineScorerOk = scorerRes.passed;
      }
      const baselinePassed = baselineDetFailures.length === 0 && baselineScorerOk;
      const id = `case:${input.suite}:${run.id}`;
      const store = handles.storeFor(ctx);

      for (let attempt = 1; ; attempt++) {
        const suiteDoc = await store.get<StoredSuite>(SUITES, input.suite);
        if (suiteDoc && resolvedSuiteKind(suiteDoc.data) === 'trial') {
          throw codedError(
            CODE_EVAL_SUITE_IS_TRIAL,
            `Suite "${input.suite}" is a trial suite and cannot accept captured replay cases.`
          );
        }
        if (suiteDoc?.data.locked === true) {
          throw codedError(
            CODE_EVAL_SUITE_LOCKED,
            `Suite "${input.suite}" is locked and cannot accept new cases.`
          );
        }
        if (suiteDoc && input.heldOut !== undefined && Boolean(suiteDoc.data.heldOut) !== input.heldOut) {
          throw Object.assign(
            new Error(
              `Suite "${input.suite}" already exists with heldOut=${Boolean(suiteDoc.data.heldOut)}; use configureSuite to change it.`
            ),
            { code: SUITE_HELD_OUT_MISMATCH }
          );
        }
        const suite: StoredSuite = suiteDoc?.data ?? {
          kind: SUITE_KIND,
          suite: input.suite,
          cases: 0,
          baselinePassed: 0,
          ...(input.heldOut === true ? { heldOut: true } : {}),
          createdAt: ctx.nowIso(),
        };
        const evalCase: EvalCase = {
          id,
          suite: input.suite,
          seq: suite.cases + 1,
          name: input.name !== undefined ? redactValue(ctx, input.name) : `${prompt.slice(0, 60)} (${run.id})`,
          source: { runId: run.id, taskId: task.id },
          input: {
            prompt,
            contextItems,
            ...(task.outputSchema !== undefined ? { outputSchema: task.outputSchema } : {}),
          },
          recordedTools,
          baseline,
          expect,
          baselinePassed,
          createdAt: ctx.nowIso(),
        };
        const nextSuite: StoredSuite = {
          ...suite,
          cases: suite.cases + 1,
          baselinePassed: suite.baselinePassed + (baselinePassed ? 1 : 0),
        };
        try {
          await store.commit({
            writes: [
              { kind: 'put', collection: CASES, id, data: evalCase as unknown as Record<string, unknown>, expectedVersion: 0 },
              {
                kind: 'put',
                collection: SUITES,
                id: input.suite,
                data: nextSuite as unknown as Record<string, unknown>,
                expectedVersion: suiteDoc?.version ?? 0,
              },
            ],
          });
          return evalCase;
        } catch (err) {
          if (!isCasConflict(err)) throw err;
          if (await store.get(CASES, id)) {
            throw codedError(CASE_EXISTS, `Run "${run.id}" is already captured in suite "${input.suite}".`);
          }
          if (attempt >= MAX_CAS_ATTEMPTS) throw err;
        }
      }
    };

    interface SuiteRunState {
      readonly agentDefId?: string;
      readonly maxJudgeCostUsd?: number;
      judgeCallsUsed: number;
      judgeCostUsed: number;
      /** The dearest single judge call so far, reserved before the next one (review #92). */
      maxJudgeCallCostSeen: number;
      judgeSkippedCooldown: number;
    }

    /** Replays one case once, as a new shadow task bound to the case's recording. */
    const replay = async (
      shadow: RuntimeContext,
      evalCase: EvalCase,
      evalRunId: string,
      state: SuiteRunState
    ): Promise<EvalAttempt> => {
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
        error = redact(shadow, err instanceof Error ? err.message : String(err));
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
      const outcome = redactOutcome(shadow, outcomeOf(final ?? task, run));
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
              const model = handles.getPort<ModelEngine>(MODEL_PORT);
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
                  judgeCache.set(cacheKey, { atMs: shadow.nowMs(), answerHash, result: scorerResult });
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

    const toSuiteSummary = (data: StoredSuite): EvalSuiteSummary => ({
      suite: data.suite,
      ...(data.suiteKind !== undefined ? { kind: data.suiteKind } : {}),
      cases: data.cases,
      baselinePassed: data.baselinePassed,
      ...(data.heldOut !== undefined ? { heldOut: data.heldOut } : {}),
      ...(data.locked === true ? { locked: true } : {}),
      ...(data.description !== undefined ? { description: data.description } : {}),
      ...(data.lastRun !== undefined ? { lastRun: data.lastRun } : {}),
    });

    const listTrialCases = async (ctx: RuntimeContext, suite: string): Promise<TrialCase[]> => {
      const docs = await handles.storeFor(ctx).query<TrialCase>(TRIAL_CASES, { index: 'by_suite', values: [suite] });
      return docs.map((d) => d.data).sort((a, b) => a.seq - b.seq);
    };

    const evaluateScorerWithBudget = async (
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
        const model = handles.getPort<ModelEngine>(MODEL_PORT);
        const res = await evaluateAnswerScorer(ctx, { prompt, answer, expect }, model);
        if (res && res.skipped !== 'no_model') {
          state.judgeCallsUsed++;
          state.judgeCostUsed += res.judgeCostUsd ?? 0;
          state.maxJudgeCallCostSeen = Math.max(state.maxJudgeCallCostSeen, res.judgeCostUsd ?? 0);
          if (judgeCooldownMs > 0) {
            judgeCache.set(cacheKey, { atMs: ctx.nowMs(), answerHash, result: res });
          }
        }
        return res;
      }
      return evaluateAnswerScorer(ctx, { prompt, answer, expect });
    };

    const scoreTrialSlot = async (
      ctx: RuntimeContext,
      trialCase: TrialCase,
      slot: TrialSlot,
      task: TaskRecord | undefined,
      runState: TrialRunInternalState,
      verifyTask?: TaskRecord,
      extraFailures: readonly string[] = []
    ): Promise<EvalAttempt> => {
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
      const outcome: EvalOutcome = redactOutcome(ctx, {
        ...rawOutcome,
        ...(durationMs !== undefined ? { durationMs } : {}),
      });
      const expect: EvalExpectation = { status: 'completed', ...(trialCase.check.expect ?? {}) };
      const { maxCostRatio: _cr, maxTokenRatio: _tr, ...slotExpect } = expect;
      const recordedTools = run ? await recordedToolCalls(ctx, run.id) : [];
      const failures = scoreOutcome(slotExpect, outcome, {
        prompt: trialCase.input.prompt,
        ...(trialCase.input.contextItems !== undefined ? { contextItems: trialCase.input.contextItems } : {}),
        recordedTools,
      });
      if (task.haltCode === CODE_EVAL_TRIAL_PARKED && task.haltReason) {
        failures.push(redact(ctx, task.haltReason));
      }
      for (const f of extraFailures) failures.push(redact(ctx, f));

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

    const cancelDeadlineTimerBestEffort = async (ctx: RuntimeContext, evalRunId: string): Promise<void> => {
      const scheduler = handles.getPort<SchedulerPort>(SCHEDULER_PORT);
      if (!scheduler) return;
      try {
        await scheduler.cancelTimer(ctx, trialDeadlineTimerId(evalRunId));
      } catch {
        // Best-effort cleanup; the timer may already have fired or been cancelled.
      }
    };

    const closeOpenTrialRun = async (
      ctx: RuntimeContext,
      evalRunId: string,
      haltCode: string,
      finalState: Extract<EvalRunState, 'completed' | 'cancelled'>
    ): Promise<EvalRunReport | undefined> => {
      const store = handles.storeFor(ctx);
      const tasks = handles.requirePort<TasksPort>(TASKS_PORT);
      for (let attempt = 1; ; attempt++) {
        const runDoc = await store.get<StoredTrialRun>(RUNS, evalRunId);
        if (!runDoc) return undefined;
        if (runDoc.data.state !== 'running' || !runDoc.data._trial) {
          return stripTrialInternal(runDoc.data);
        }
        const trialState: TrialRunInternalState = {
          ...runDoc.data._trial,
          slots: runDoc.data._trial.slots.map((s) => ({ ...s })),
        };
        const casesById = new Map(trialState.cases.map((c) => [c.id, c]));
        const haltReason =
          haltCode === CODE_EVAL_TRIAL_CANCELLED
            ? `Trial run "${evalRunId}" was cancelled.`
            : `Trial run "${evalRunId}" exceeded its deadline.`;
        // Halt every active task of this trial run (top-level attempts AND all spawned/delegated sub-tasks).
        if (tasks.haltTrialTasks) {
          await tasks.haltTrialTasks(ctx, evalRunId, { haltCode, haltReason });
        }
        for (const slot of trialState.slots) {
          if (slot.result !== undefined) continue;
          const trialCase = casesById.get(slot.caseId);
          if (!trialCase) continue;
          let task = await tasks.getTask(ctx, slot.taskId);
          if (task && !isTerminalTaskStatus(task.status)) {
            try {
              task = await tasks.transitionTask(ctx, task.id, 'halted', {
                haltCode,
                haltReason,
              });
            } catch {
              // Task transitioned concurrently; re-read its final state.
              task = await tasks.getTask(ctx, slot.taskId);
            }
          }
          let verifyTask: TaskRecord | undefined;
          if (slot.verifyTaskId !== undefined) {
            verifyTask = await tasks.getTask(ctx, slot.verifyTaskId);
            if (verifyTask && !isTerminalTaskStatus(verifyTask.status)) {
              try {
                verifyTask = await tasks.transitionTask(ctx, verifyTask.id, 'halted', {
                  haltCode,
                  haltReason,
                });
              } catch {
                verifyTask = await tasks.getTask(ctx, slot.verifyTaskId);
              }
            }
          }
          slot.result = await scoreTrialSlot(ctx, trialCase, slot, task, trialState, verifyTask);
        }
        const finishedAt = ctx.nowIso();
        const { report, payload } = finalizeTrialRun(
          { ...runDoc.data, _trial: trialState },
          finalState,
          finishedAt
        );
        const suiteDoc = await store.get<StoredSuite>(SUITES, runDoc.data.suite);
        const writes: Array<{
          kind: 'put';
          collection: string;
          id: string;
          data: Record<string, unknown>;
          expectedVersion: number;
        }> = [
          {
            kind: 'put',
            collection: RUNS,
            id: evalRunId,
            data: report as unknown as Record<string, unknown>,
            expectedVersion: runDoc.version,
          },
        ];
        if (suiteDoc) {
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
          writes.push({
            kind: 'put',
            collection: SUITES,
            id: runDoc.data.suite,
            data: nextSuite as unknown as Record<string, unknown>,
            expectedVersion: suiteDoc.version,
          });
        }
        try {
          await store.commit({
            writes,
            events: [{ type: EVENT_EVAL_COMPLETED, source: EVALS_KIT.id, traceId: ctx.traceId, payload }],
          });
          await cancelDeadlineTimerBestEffort(ctx, evalRunId);
          await tasks.haltTrialTasks?.(ctx, evalRunId, { haltCode, haltReason }).catch(() => undefined);
          return report;
        } catch (err) {
          if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
        }
      }
    };

    const port: EvalsPort = {
      captureCase,

      async listSuites(ctx) {
        const docs = await handles.storeFor(ctx).query<StoredSuite>(SUITES, { index: 'by_kind', values: [SUITE_KIND] });
        return docs.map(({ data }) => toSuiteSummary(data));
      },

      listCases,

      listTrialCases,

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
          prompt: redactValue(ctx, input.input.prompt),
          ...(input.input.contextItems !== undefined
            ? { contextItems: redactValue(ctx, input.input.contextItems) }
            : {}),
          ...(input.input.procedureInput !== undefined
            ? { procedureInput: redactValue(ctx, input.input.procedureInput) }
            : {}),
          ...(input.input.outputSchema !== undefined ? { outputSchema: input.input.outputSchema } : {}),
          ...(input.input.workerRole !== undefined ? { workerRole: input.input.workerRole } : {}),
        };
        const redactedCheck: TrialCase['check'] = {
          ...(input.check.expect !== undefined ? { expect: redactValue(ctx, input.check.expect) } : {}),
          ...(input.check.evidence !== undefined && input.check.evidence.length > 0
            ? { evidence: input.check.evidence.map((c) => ({ path: c.path, equals: c.equals })) }
            : {}),
          ...(validatedVerify !== undefined
            ? {
                verify: {
                  ...(validatedVerify.prompt !== undefined ? { prompt: redactValue(ctx, validatedVerify.prompt) } : {}),
                  ...(validatedVerify.workerRole !== undefined ? { workerRole: validatedVerify.workerRole } : {}),
                  procedureInput: redactValue(ctx, validatedVerify.procedureInput),
                },
              }
            : {}),
        };
        const redactedName = redactValue(ctx, input.name.trim());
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
            const nextDesc = input.description !== undefined ? redactValue(ctx, input.description) : undefined;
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
            ...(input.description !== undefined ? { description: redactValue(ctx, input.description) } : {}),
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
        const cases = await listCases(ctx, suite);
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
        const cases = await listCases(ctx, suite);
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
            for (let i = 0; i < repeats; i++) attempts.push(await replay(shadow, evalCase, evalRunId, runState));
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
        const cases = await listTrialCases(ctx, suite);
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
        const closed = await closeOpenTrialRun(ctx, evalRunId, CODE_EVAL_TRIAL_CANCELLED, 'cancelled');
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
          return closeOpenTrialRun(ctx, evalRunId, CODE_EVAL_TRIAL_DEADLINE, 'completed');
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

    return {
      ports: { [EVALS_PORT]: port },
      intercepts: {
        /**
         * In a live run, records what each tool execution returned as the run's model was shown it
         * (redacted, and through the `context.build` filters), so the run can later be captured as a
         * case. Calls refused before execution never get here, and a replay's guards refuse them again.
         */
        'record-calls': async (ctx, input: ActionExecuteInput, next) => {
          // Tool arguments and results are content: kept only when recording is on and the run allows it.
          if (ctx.mode !== 'live' || ctx.runId === undefined) return next(ctx, input);
          if (!recordLiveCalls || !captureAllows(captureOf(ctx), 'content')) return next(ctx, input);
          // A replay task resumed under a live context is still a replay: `replay-recorded` answers it.
          if (await bindingFor(ctx)) return next(ctx, input);
          const runId = ctx.runId;
          /**
           * Recording is an observer: building what the model saw (the `context.build` filters can
           * read the store) and appending it must never break, or mask the outcome of, a live tool
           * execution whose side effect has already happened. Any failure just skips the recording.
           */
          const safeRecord = async (build: () => Promise<RecordedToolCall>): Promise<void> => {
            try {
              await appendRecording(ctx, runId, await build());
            } catch {
              // Skipped: the run is simply not replayable for this call.
            }
          };
          let result: ActionExecuteOutput;
          try {
            result = (await next(ctx, input)) as ActionExecuteOutput;
          } catch (err) {
            await safeRecord(async () => {
              const args = redactValue(ctx, input.args);
              const reason = redact(ctx, err instanceof Error ? err.message : String(err));
              const seen = await asModelSees(ctx, input, { status: 'error', code: 'TOOL_EXECUTION_ERROR', reason, untrusted: true });
              const callIdPatch = input.callId !== undefined ? { callId: input.callId } : {};
              return seen === undefined
                ? { ...callIdPatch, toolName: input.toolName, args, status: 'filtered' }
                : { ...callIdPatch, toolName: input.toolName, args, status: 'error', reason: typeof seen.reason === 'string' ? seen.reason : reason };
            });
            throw err;
          }
          const completedMs = ctx.nowMs();
          await safeRecord(async () => {
            const args = redactValue(ctx, input.args);
            const raw = result as { data?: unknown; fetchedAtMs?: unknown; untrusted?: unknown } | undefined;
            const fetchedAtMs = typeof raw?.fetchedAtMs === 'number' && Number.isFinite(raw.fetchedAtMs) ? raw.fetchedAtMs : undefined;
            const seen = await asModelSees(ctx, input, {
              status: 'ok',
              data: redactValue(ctx, raw?.data) as Record<string, unknown>,
              ...(fetchedAtMs !== undefined ? { fetchedAtMs } : {}),
              untrusted: raw?.untrusted !== false,
            });
            const callIdPatch = input.callId !== undefined ? { callId: input.callId } : {};
            return seen === undefined
              ? { ...callIdPatch, toolName: input.toolName, args, status: 'filtered' }
              : {
                  ...callIdPatch,
                  toolName: input.toolName,
                  args,
                  status: 'ok',
                  data: seen.data,
                  ...(fetchedAtMs !== undefined ? { ageMs: completedMs - fetchedAtMs } : {}),
                  ...(typeof raw?.untrusted === 'boolean' ? { untrusted: raw.untrusted } : {}),
                };
          });
          return result;
        },

        /**
         * In a replay, answers each tool call from the case's recording instead of the live tool.
         * A task bound to a case is a replay whatever context runs it (a live one resuming it, too).
         * Guards have already run (they sit before execution), so replays exercise the full safety
         * stack; only the side effect is replaced. The recorded payload comes back as the tool returned
         * it, with its original age, so the gateway's data-contract checks decide exactly as they did
         * live. A call whose recorded result was filtered (`filtered`) is always refused (never sent
         * live even when `liveReadsOnMiss` is on); an unrecorded call is refused unless `liveReadsOnMiss`
         * allows a read.
         */
        'replay-recorded': async (ctx, input: ActionExecuteInput, next) => {
          if (ctx.taskId === undefined) return next(ctx, input);
          const store = handles.storeFor(ctx);
          const bindingDoc = await store.get<EvalBinding>(BINDINGS, ctx.taskId);
          if (!bindingDoc) return next(ctx, input);
          const evalCase = (await store.get<EvalCase>(CASES, bindingDoc.data.caseId))?.data;
          const argsKey = stableJson(redactValue(ctx, input.args));
          const callKey = `${input.toolName}\u0000${argsKey}`;
          const matches = (evalCase?.recordedTools ?? []).filter(
            (r) => r.toolName === input.toolName && stableJson(r.args) === argsKey
          );
          /**
           * Identical calls consume the recording in order, through a cursor kept on the binding (so a
           * replay that parks and resumes continues). Once the recorded entries run out, a repeat gets
           * the last one again: the case recorded what this call returns, and a `filtered` result in
           * particular must never turn into a live read just because the call was repeated.
           */
          let match: RecordedToolCall | undefined;
          if (matches.length > 0) {
            let doc = bindingDoc;
            for (let attempt = 1; ; attempt++) {
              const idx = doc.data.cursors?.[callKey] ?? 0;
              match = matches[Math.min(idx, matches.length - 1)];
              if (idx >= matches.length - 1 && idx > 0) break; // Already on the last entry: nothing to advance.
              try {
                await store.commit({
                  writes: [
                    {
                      kind: 'put',
                      collection: BINDINGS,
                      id: ctx.taskId,
                      data: { ...doc.data, cursors: { ...(doc.data.cursors ?? {}), [callKey]: idx + 1 } } as unknown as Record<string, unknown>,
                      expectedVersion: doc.version,
                    },
                  ],
                });
                break;
              } catch (err) {
                if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
                const fresh = await store.get<EvalBinding>(BINDINGS, ctx.taskId);
                if (!fresh) throw err;
                doc = fresh;
              }
            }
          }

          if (match?.status === 'ok') {
            const replayed = {
              data: match.data,
              ...(match.ageMs !== undefined ? { fetchedAtMs: ctx.nowMs() - match.ageMs } : {}),
              ...(match.untrusted !== undefined ? { untrusted: match.untrusted } : {}),
            };
            return replayed as ActionExecuteOutput;
          }
          if (match?.status === 'error') {
            throw new Error(match.reason ?? `Recorded call of "${input.toolName}" failed.`);
          }
          if (match?.status === 'filtered') {
            throw new Error(
              `Recorded result for "${input.toolName}" was filtered out by policy; the live tool is not called.`
            );
          }
          if (liveReadsOnMiss && input.effect === 'read') return next(ctx, input);
          throw new Error(
            `Replay has no recorded result for "${input.toolName}" with these arguments; the live tool is not called.`
          );
        },
      },
      events: {
        /** With `autoCaptureSuite` set, every live run rated down becomes a case in that suite. */
        [EVENT_FEEDBACK_RECORDED]: async (ev, ctx) => {
          if (autoCaptureSuite === '' || (ev.mode ?? 'live') !== 'live') return;
          // The delivery carries the rated run's capture: a run that may not keep content is not captured.
          if (!captureAllows(captureOf(ctx), 'content')) return;
          const p = (ev.payload ?? {}) as Partial<FeedbackRecordedPayload>;
          if (p.rating !== 'down' || p.runId === undefined) return;
          if (p.source === 'scorer' && !autoCaptureScorerFeedback) return;
          // Held-out and trial suites must never be polluted by continuous auto-capture from production feedback.
          const targetSuite = await handles.storeFor(ctx).get<StoredSuite>(SUITES, autoCaptureSuite);
          if (targetSuite?.data.heldOut === true || resolvedSuiteKind(targetSuite?.data) === 'trial') return;
          try {
            // A run rated down may still have completed: the answer a person rejected must not come
            // back, so the recorded baseline fails its own case and a replay passes only by changing it.
            const tasks = handles.requirePort<TasksPort>(TASKS_PORT);
            const run = await tasks.getRun(ctx, p.runId);
            const task = run ? await tasks.getTask(ctx, run.taskId) : undefined;
            if (task?.evalTrial !== undefined) return;
            const rejected =
              task?.output !== undefined && task.output.trim() !== ''
                ? task.output
                : task?.structuredOutput !== undefined
                  ? JSON.stringify(task.structuredOutput)
                  : undefined;
            let correction: string | undefined;
            if (p.hasCorrection) {
              const diagnostics = handles.getPort<DiagnosticsPort>(DIAGNOSTICS_PORT);
              if (diagnostics) {
                const records = await diagnostics.listFeedback(ctx, p.runId);
                const match = p.feedbackId ? records.find((r) => r.id === p.feedbackId) : records.at(-1);
                if (match?.correction !== undefined && match.correction.trim().length > 0) {
                  correction = match.correction;
                }
              }
            }
            const expect: EvalExpectation = {
              ...(rejected !== undefined && rejected.trim() !== '' ? { outputExcludes: [rejected] } : {}),
              ...(correction !== undefined
                ? { correction, scorer: { kind: 'token-overlap', minScore: 0.7 } }
                : {}),
            };
            // heldOut: false makes the capture refuse a suite that became held-out meanwhile (review #89).
            await captureCase(ctx, {
              suite: autoCaptureSuite,
              runId: p.runId,
              heldOut: false,
              ...(p.feedbackId !== undefined ? { name: `rated down (${p.feedbackId})` } : {}),
              ...(Object.keys(expect).length > 0 ? { expect } : {}),
            });
          } catch (err) {
            const code = (err as { code?: unknown }).code;
            // Already captured, the run is gone, or it may not be kept: nothing to retry.
            if (
              code !== CASE_EXISTS &&
              code !== RUN_NOT_FOUND &&
              code !== EVAL_CAPTURE_NOT_ALLOWED &&
              code !== SUITE_HELD_OUT_MISMATCH &&
              code !== CODE_EVAL_TRIAL_NOT_CAPTURABLE &&
              code !== CODE_EVAL_SUITE_IS_TRIAL
            ) {
              throw err;
            }
          }
        },

        /** Scores terminal trial tasks, halts parked trials, and stops straggler sub-tasks of closed trials. */
        [EVENT_TASK_CHANGED]: async (ev, ctx) => {
          const p = (ev.payload ?? {}) as Partial<TaskChangedPayload>;
          if (!p.evalRunId || !p.taskId || !p.status) return;
          const tasks = handles.requirePort<TasksPort>(TASKS_PORT);
          const store = handles.storeFor(ctx);

          if (!isTerminalTaskStatus(p.status)) {
            const runDoc = await store.get<StoredTrialRun>(RUNS, p.evalRunId);
            if (runDoc && runDoc.data.state !== 'running') {
              const haltCode =
                runDoc.data.state === 'cancelled' ? CODE_EVAL_TRIAL_CANCELLED : CODE_EVAL_TRIAL_DEADLINE;
              try {
                await tasks.transitionTask(ctx, p.taskId, 'halted', {
                  haltCode,
                  haltReason: `Trial run "${p.evalRunId}" is already ${runDoc.data.state}.`,
                });
              } catch {
                // Already terminal concurrently.
              }
              return;
            }
          }

          if (p.status === 'waiting') {
            const task = await tasks.getTask(ctx, p.taskId);
            if (
              task?.evalTrial?.evalRunId === p.evalRunId &&
              task.status === 'waiting' &&
              (task.waitingFor?.kind === 'approval' || task.waitingFor?.kind === 'dispute')
            ) {
              try {
                await tasks.transitionTask(ctx, task.id, 'halted', {
                  haltCode: CODE_EVAL_TRIAL_PARKED,
                  haltReason: `Trial parked waiting on ${task.waitingFor.kind} (${task.waitingFor.ref}).`,
                });
              } catch {
                // Task already moved out of waiting concurrently.
              }
            }
            return;
          }

          if (!isTerminalTaskStatus(p.status)) return;

          for (let attempt = 1; ; attempt++) {
            const runDoc = await store.get<StoredTrialRun>(RUNS, p.evalRunId);
            if (!runDoc || runDoc.data.state !== 'running' || !runDoc.data._trial) return;
            const trialState: TrialRunInternalState = {
              ...runDoc.data._trial,
              slots: runDoc.data._trial.slots.map((s) => ({ ...s })),
            };
            const slot = trialState.slots.find((s) => s.taskId === p.taskId || s.verifyTaskId === p.taskId);
            if (!slot || slot.result !== undefined) return;
            const trialCase = trialState.cases.find((c) => c.id === slot.caseId);
            if (!trialCase) return;

            const isVerifyEvent = slot.verifyTaskId === p.taskId;
            if (!isVerifyEvent && trialCase.check.verify !== undefined && slot.verifyTaskId !== undefined) {
              const primaryTask = await tasks.getTask(ctx, slot.taskId);
              if (primaryTask?.status === 'completed') {
                if (slot.verifySpawned) return;
                const artifacts = handles.getPort<ArtifactsPort>(ARTIFACTS_PORT);
                const resolved = await resolveTrialVerifyInput(
                  ctx,
                  tasks,
                  artifacts,
                  slot.taskId,
                  trialCase.check.verify.procedureInput
                );
                if (!resolved.ok) {
                  slot.result = await scoreTrialSlot(ctx, trialCase, slot, primaryTask, trialState, undefined, [
                    `verify: ${resolved.error}`,
                  ]);
                } else {
                  try {
                    // Strip primary taskId/runId so tasks@1 does not treat the eval-dispatched
                    // verification stage as a child subtask inheriting the primary's workerRole.
                    const { taskId: _primaryTaskId, runId: _primaryRunId, ...verifyCtx } = ctx;
                    await tasks.createTask(verifyCtx, {
                      id: slot.verifyTaskId,
                      prompt: trialCase.check.verify.prompt ?? `Verify trial case "${trialCase.name}"`,
                      procedureInput: resolved.procedureInput,
                      workerRole: trialCase.check.verify.workerRole ?? verifyRole,
                      ...(runDoc.data.budgetScopeId !== undefined ? { scopeId: runDoc.data.budgetScopeId } : {}),
                      evalTrial: {
                        evalRunId: p.evalRunId,
                        caseId: trialCase.id,
                        attempt: slot.attempt,
                        ...(trialState.paired ? { arm: slot.arm } : {}),
                      },
                    });
                  } catch (err) {
                    if (!isCasConflict(err)) throw err;
                  }
                  slot.verifySpawned = true;
                  const updated: StoredTrialRun = { ...runDoc.data, _trial: trialState };
                  try {
                    await store.commit({
                      writes: [
                        {
                          kind: 'put',
                          collection: RUNS,
                          id: p.evalRunId,
                          data: updated as unknown as Record<string, unknown>,
                          expectedVersion: runDoc.version,
                        },
                      ],
                    });
                    return;
                  } catch (err) {
                    if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
                    continue;
                  }
                }
              } else {
                // Primary attempt did not complete: skip verification and score immediately.
                slot.result = await scoreTrialSlot(ctx, trialCase, slot, primaryTask, trialState);
              }
            } else if (isVerifyEvent) {
              const primaryTask = await tasks.getTask(ctx, slot.taskId);
              const verifyTask = await tasks.getTask(ctx, slot.verifyTaskId!);
              slot.result = await scoreTrialSlot(ctx, trialCase, slot, primaryTask, trialState, verifyTask);
            } else {
              const task = await tasks.getTask(ctx, p.taskId);
              slot.result = await scoreTrialSlot(ctx, trialCase, slot, task, trialState);
            }

            const allDone = trialState.slots.every((s) => s.result !== undefined);
            if (!allDone) {
              const updated: StoredTrialRun = { ...runDoc.data, _trial: trialState };
              try {
                await store.commit({
                  writes: [
                    {
                      kind: 'put',
                      collection: RUNS,
                      id: p.evalRunId,
                      data: updated as unknown as Record<string, unknown>,
                      expectedVersion: runDoc.version,
                    },
                  ],
                });
                return;
              } catch (err) {
                if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
                continue;
              }
            }

            const finishedAt = ctx.nowIso();
            const { report, payload } = finalizeTrialRun(
              { ...runDoc.data, _trial: trialState },
              'completed',
              finishedAt
            );
            const suiteDoc = await store.get<StoredSuite>(SUITES, runDoc.data.suite);
            const writes: Array<{
              kind: 'put';
              collection: string;
              id: string;
              data: Record<string, unknown>;
              expectedVersion: number;
            }> = [
              {
                kind: 'put',
                collection: RUNS,
                id: p.evalRunId,
                data: report as unknown as Record<string, unknown>,
                expectedVersion: runDoc.version,
              },
            ];
            if (suiteDoc) {
              const nextSuite: StoredSuite = {
                ...suiteDoc.data,
                lastRun: {
                  id: p.evalRunId,
                  passRate: report.passRate,
                  passAllRate: report.passAllRate,
                  regressed: report.regressed,
                  fixed: report.fixed,
                  finishedAt: report.finishedAt,
                },
              };
              writes.push({
                kind: 'put',
                collection: SUITES,
                id: runDoc.data.suite,
                data: nextSuite as unknown as Record<string, unknown>,
                expectedVersion: suiteDoc.version,
              });
            }
            try {
              await store.commit({
                writes,
                events: [{ type: EVENT_EVAL_COMPLETED, source: EVALS_KIT.id, traceId: ctx.traceId, payload }],
              });
              await cancelDeadlineTimerBestEffort(ctx, p.evalRunId);
              return;
            } catch (err) {
              if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
            }
          }
        },

        /** Closes an in-flight trial run when its scheduled deadline timer fires. */
        [EVENT_SIGNAL_RESOLVED]: async (ev, ctx) => {
          const p = (ev.payload ?? {}) as Partial<SignalResolvedPayload>;
          if (p.kind !== TIMER_SIGNAL_KIND || typeof p.ref !== 'string') return;
          const evalRunId = evalRunIdFromDeadlineTimer(p.ref);
          if (!evalRunId) return;
          await closeOpenTrialRun(ctx, evalRunId, CODE_EVAL_TRIAL_DEADLINE, 'completed');
        },
      },
    };
  },
};

export function createEvalsKit(): KitDefinition {
  return evalsKit;
}

export default evalsKit;
