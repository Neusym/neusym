import { DIAGNOSTICS_EVENTS, EVENT_FEEDBACK_RECORDED, type FeedbackRecordedPayload } from '@nsym/contract-diagnostics';
import {
  EVAL_CAPTURE_NOT_ALLOWED,
  EVALS_CONTRACT,
  EVALS_EVENTS,
  EVALS_PORT,
  EVENT_EVAL_COMPLETED,
  type EvalCompletedPayload,
  type CaptureCaseInput,
  type EvalAttempt,
  type EvalCase,
  type EvalCaseResult,
  type EvalExpectation,
  type EvalOutcome,
  type EvalRunReport,
  type EvalsPort,
  type EvalSuiteSummary,
  type EvalVerdict,
  type RecordedToolCall,
} from '@nsym/contract-evals';
import {
  CONTEXT_KIND_TOOL_OUTPUT,
  EXECUTOR_POINTS,
  POINT_CONTEXT_BUILD,
  toolContextSource,
  type ContextBuildInput,
} from '@nsym/contract-executor';
import { SECRETS_CONTRACT, SECRETS_PORT, type SecretsPort } from '@nsym/contract-secrets';
import {
  isTerminalTaskStatus,
  TASKS_CONTRACT,
  TASKS_PORT,
  type RunRecord,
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
  captureAllows,
  captureOf,
  narrowestCapture,
  stableJson,
  StoreError,
  type ContextItem,
  type KitDefinition,
  type KitManifest,
  type RuntimeContext,
} from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };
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
  extractNumericClaims,
  flattenSourceText,
  runDeterministicTurnChecks,
  type TurnCheckInput,
};

export const EVALS_KIT: KitManifest = kitJson as KitManifest;

const SUITES = 'eval_suites';
const CASES = 'eval_cases';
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
const RUN_NOT_FOUND = 'EVAL_RUN_NOT_FOUND';

interface StoredSuite {
  kind: typeof SUITE_KIND;
  suite: string;
  cases: number;
  baselinePassed: number;
  lastRun?: EvalSuiteSummary['lastRun'];
  createdAt: string;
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
  return {
    status: task.status,
    ...(task.haltCode !== undefined ? { haltCode: task.haltCode } : {}),
    ...(output !== undefined ? { output } : {}),
    steps: run?.checkpoint.step ?? 0,
  };
}

export const evalsKit: KitDefinition = {
  manifest: EVALS_KIT,
  contracts: {
    ports: [EVALS_CONTRACT, TASKS_CONTRACT, SECRETS_CONTRACT],
    points: [...TOOLS_POINTS, ...EXECUTOR_POINTS],
    events: [...EVALS_EVENTS, ...DIAGNOSTICS_EVENTS],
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

    /** Appends one execution to its run's recording; tool calls within one run never run concurrently. */
    const appendRecording = async (ctx: RuntimeContext, runId: string, call: RecordedToolCall): Promise<void> => {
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
      const baselinePassed = scoreOutcome(expect, baseline, { prompt, contextItems, recordedTools }).length === 0;
      const id = `case:${input.suite}:${run.id}`;
      const store = handles.storeFor(ctx);

      for (let attempt = 1; ; attempt++) {
        const suiteDoc = await store.get<StoredSuite>(SUITES, input.suite);
        const suite: StoredSuite = suiteDoc?.data ?? {
          kind: SUITE_KIND,
          suite: input.suite,
          cases: 0,
          baselinePassed: 0,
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

    /** Replays one case once, as a new shadow task bound to the case's recording. */
    const replay = async (shadow: RuntimeContext, evalCase: EvalCase, evalRunId: string): Promise<EvalAttempt> => {
      const tasks = handles.requirePort<TasksPort>(TASKS_PORT);
      const task = await tasks.createTask(shadow, {
        prompt: evalCase.input.prompt,
        contextItems: evalCase.input.contextItems,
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
      });
      return {
        taskId: task.id,
        ...(run !== undefined ? { runId: run.id } : {}),
        outcome,
        passed: failures.length === 0 && error === undefined,
        failures,
        ...(error !== undefined ? { error } : {}),
      };
    };

    const port: EvalsPort = {
      captureCase,

      async listSuites(ctx) {
        const docs = await handles.storeFor(ctx).query<StoredSuite>(SUITES, { index: 'by_kind', values: [SUITE_KIND] });
        return docs.map(({ data }) => ({
          suite: data.suite,
          cases: data.cases,
          baselinePassed: data.baselinePassed,
          ...(data.lastRun !== undefined ? { lastRun: data.lastRun } : {}),
        }));
      },

      listCases,

      async runSuite(ctx, suite, options = {}) {
        const cases = await listCases(ctx, suite);
        if (cases.length === 0) throw new Error(`Suite "${suite}" has no cases.`);
        const rawRepeats = options.repeats ?? 1;
        if (typeof rawRepeats !== 'number' || !Number.isFinite(rawRepeats) || rawRepeats < 1) {
          throw new Error(`runSuite repeats must be a positive finite number, got ${rawRepeats}.`);
        }
        const repeats = Math.min(Math.max(1, Math.floor(rawRepeats)), maxRepeats);
        const evalRunId = ctx.nextId('evalrun');
        const startedAt = ctx.nowIso();
        // Shadow mode: the replay intercept answers tool calls from the recording, and every event
        // the replay commits says it was a shadow run (diagnostics leaves those out of live reports).
        const shadow: RuntimeContext = { ...ctx, mode: 'shadow' };

        const results: EvalCaseResult[] = [];
        for (const evalCase of cases) {
          const attempts: EvalAttempt[] = [];
          for (let i = 0; i < repeats; i++) attempts.push(await replay(shadow, evalCase, evalRunId));
          const passed = attempts.filter((a) => a.passed).length;
          const passedAll = passed === attempts.length;
          results.push({
            caseId: evalCase.id,
            name: evalCase.name,
            baselinePassed: evalCase.baselinePassed,
            attempts,
            passRate: round(passed / attempts.length),
            passedAll,
            verdict: verdictOf(evalCase.baselinePassed, passedAll),
          });
        }

        const attemptCount = results.reduce((n, r) => n + r.attempts.length, 0);
        const passedAttempts = results.reduce((n, r) => n + r.attempts.filter((a) => a.passed).length, 0);
        const report: EvalRunReport = {
          id: evalRunId,
          suite,
          repeats,
          startedAt,
          finishedAt: ctx.nowIso(),
          cases: results,
          passRate: round(passedAttempts / attemptCount),
          passAllRate: round(results.filter((r) => r.passedAll).length / results.length),
          fixed: results.filter((r) => r.verdict === 'fixed').length,
          regressed: results.filter((r) => r.verdict === 'regressed').length,
        };
        const payload: EvalCompletedPayload = {
          evalRunId,
          suite,
          cases: results.length,
          passRate: report.passRate,
          passAllRate: report.passAllRate,
          regressed: report.regressed,
          fixed: report.fixed,
        };

        const store = handles.storeFor(ctx);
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

      async getReport(ctx, evalRunId) {
        return (await handles.storeFor(ctx).get<EvalRunReport>(RUNS, evalRunId))?.data;
      },

      async pruneRecordings(ctx, options = {}) {
        const days = options.olderThanDays ?? recordingRetentionDays;
        if (!Number.isFinite(days) || days < 0) throw new Error(`olderThanDays must be a non-negative number, got ${days}.`);
        const before = new Date(ctx.nowMs() - days * DAY_MS).toISOString();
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
              return seen === undefined
                ? { toolName: input.toolName, args, status: 'filtered' }
                : { toolName: input.toolName, args, status: 'error', reason: typeof seen.reason === 'string' ? seen.reason : reason };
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
            return seen === undefined
              ? { toolName: input.toolName, args, status: 'filtered' }
              : {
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
          try {
            // A run rated down may still have completed: the answer a person rejected must not come
            // back, so the recorded baseline fails its own case and a replay passes only by changing it.
            const tasks = handles.requirePort<TasksPort>(TASKS_PORT);
            const run = await tasks.getRun(ctx, p.runId);
            const task = run ? await tasks.getTask(ctx, run.taskId) : undefined;
            const rejected =
              task?.output !== undefined && task.output.trim() !== ''
                ? task.output
                : task?.structuredOutput !== undefined
                  ? JSON.stringify(task.structuredOutput)
                  : undefined;
            await captureCase(ctx, {
              suite: autoCaptureSuite,
              runId: p.runId,
              ...(p.feedbackId !== undefined ? { name: `rated down (${p.feedbackId})` } : {}),
              ...(rejected !== undefined && rejected.trim() !== '' ? { expect: { outputExcludes: [rejected] } } : {}),
            });
          } catch (err) {
            const code = (err as { code?: unknown }).code;
            // Already captured, the run is gone, or it may not be kept: nothing to retry.
            if (code !== CASE_EXISTS && code !== RUN_NOT_FOUND && code !== EVAL_CAPTURE_NOT_ALLOWED) throw err;
          }
        },
      },
    };
  },
};

export function createEvalsKit(): KitDefinition {
  return evalsKit;
}

export default evalsKit;
