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
import { SECRETS_CONTRACT, SECRETS_PORT, type SecretsPort } from '@nsym/contract-secrets';
import { TASKS_CONTRACT, TASKS_PORT, type RunRecord, type TaskRecord, type TasksPort } from '@nsym/contract-tasks';
import {
  TOOLS_POINTS,
  type ActionExecuteInput,
  type ActionExecuteOutput,
} from '@nsym/contract-tools';
import {
  captureAllows,
  captureOf,
  narrowestCapture,
  stableJson,
  StoreError,
  type KitDefinition,
  type KitManifest,
  type RuntimeContext,
} from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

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

/** Each expectation the outcome misses, in a sentence. Empty means the outcome passes. */
export function scoreOutcome(expect: EvalExpectation, outcome: EvalOutcome): string[] {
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
  return failures;
}

function verdictOf(baselinePassed: boolean, passedAll: boolean): EvalVerdict {
  if (baselinePassed) return passedAll ? 'pass' : 'regressed';
  return passedAll ? 'fixed' : 'fail';
}

function outcomeOf(task: TaskRecord, run: RunRecord | undefined): EvalOutcome {
  const output =
    task.output ?? (task.structuredOutput !== undefined ? JSON.stringify(task.structuredOutput) : undefined);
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
    points: TOOLS_POINTS,
    events: [...EVALS_EVENTS, ...DIAGNOSTICS_EVENTS],
  },
  create(handles, config) {
    const autoCaptureSuite = config.autoCaptureSuite as string;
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

      const baseline = outcomeOf(task, run);
      const expect: EvalExpectation = {
        status: 'completed',
        ...(baseline.haltCode !== undefined ? { forbidHaltCodes: [baseline.haltCode] } : {}),
        ...input.expect,
      };
      const baselinePassed = scoreOutcome(expect, baseline).length === 0;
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
          name: input.name ?? `${task.prompt.slice(0, 60)} (${run.id})`,
          source: { runId: run.id, taskId: task.id },
          input: {
            prompt: task.prompt,
            contextItems: task.contextItems,
            ...(task.outputSchema !== undefined ? { outputSchema: task.outputSchema } : {}),
          },
          recordedTools: await recordedToolCalls(ctx, run.id),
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
      }
      const run = await tasks.getLatestRunForTask(shadow, task.id);
      const outcome = outcomeOf(final ?? task, run);
      const failures = scoreOutcome(evalCase.expect, outcome);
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
        const repeats = Math.min(Math.max(1, Math.floor(options.repeats ?? 1)), maxRepeats);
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
         * In a live run, records what each tool execution returned (redacted), so the run can later be
         * captured as a case. Calls refused before execution never get here, and a replay's guards
         * refuse them again.
         */
        'record-calls': async (ctx, input: ActionExecuteInput, next) => {
          // Tool arguments and results are content: kept only when recording is on and the run allows it.
          if (ctx.mode !== 'live' || ctx.runId === undefined) return next(ctx, input);
          if (!recordLiveCalls || !captureAllows(captureOf(ctx), 'content')) return next(ctx, input);
          const startedMs = ctx.nowMs();
          const args = redactValue(ctx, input.args);
          let result: ActionExecuteOutput;
          try {
            result = (await next(ctx, input)) as ActionExecuteOutput;
          } catch (err) {
            await appendRecording(ctx, ctx.runId, {
              toolName: input.toolName,
              args,
              status: 'error',
              reason: redact(ctx, err instanceof Error ? err.message : String(err)),
            });
            throw err;
          }
          const fetchedAtMs = (result as { fetchedAtMs?: unknown } | undefined)?.fetchedAtMs;
          await appendRecording(ctx, ctx.runId, {
            toolName: input.toolName,
            args,
            status: 'ok',
            data: redactValue(ctx, (result as { data?: unknown } | undefined)?.data),
            ...(typeof fetchedAtMs === 'number' && Number.isFinite(fetchedAtMs)
              ? { ageMs: Math.max(0, startedMs - fetchedAtMs) }
              : {}),
            ...(typeof result?.untrusted === 'boolean' ? { untrusted: result.untrusted } : {}),
          });
          return result;
        },

        /**
         * In a replay, answers each tool call from the case's recording instead of the live tool.
         * Guards have already run (they sit before execution), so replays exercise the full safety
         * stack; only the side effect is replaced. The recorded payload comes back as the tool returned
         * it, with its original age, so the gateway's data-contract checks decide exactly as they did
         * live. A call the recording never made is refused, never sent live (unless `liveReadsOnMiss`
         * allows a read).
         */
        'replay-recorded': async (ctx, input: ActionExecuteInput, next) => {
          if (ctx.mode === 'live' || ctx.taskId === undefined) return next(ctx, input);
          const store = handles.storeFor(ctx);
          const binding = await store.get<EvalBinding>(BINDINGS, ctx.taskId);
          if (!binding) return next(ctx, input);
          const evalCase = (await store.get<EvalCase>(CASES, binding.data.caseId))?.data;
          const argsKey = stableJson(input.args);
          const match = evalCase?.recordedTools.find(
            (r) => r.toolName === input.toolName && stableJson(r.args) === argsKey
          );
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
          if (liveReadsOnMiss && input.effect === 'read') return next(ctx, input);
          throw new Error(
            `Replay has no recorded result for "${input.toolName}" with these arguments; the live tool is not called.`
          );
        },
      },
      events: {
        /** With `autoCaptureSuite` set, every run rated down becomes a case in that suite. */
        [EVENT_FEEDBACK_RECORDED]: async (ev, ctx) => {
          if (autoCaptureSuite === '') return;
          // The delivery carries the rated run's capture: a run that may not keep content is not captured.
          if (!captureAllows(captureOf(ctx), 'content')) return;
          const p = (ev.payload ?? {}) as Partial<FeedbackRecordedPayload>;
          if (p.rating !== 'down' || p.runId === undefined) return;
          try {
            // A run rated down may still have completed: the answer a person rejected must not come
            // back, so the recorded baseline fails its own case and a replay passes only by changing it.
            const tasks = handles.requirePort<TasksPort>(TASKS_PORT);
            const run = await tasks.getRun(ctx, p.runId);
            const rejected = run ? (await tasks.getTask(ctx, run.taskId))?.output : undefined;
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
