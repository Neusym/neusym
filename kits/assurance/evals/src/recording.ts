import {
  CODE_EVAL_SUITE_IS_TRIAL,
  CODE_EVAL_SUITE_LOCKED,
  CODE_EVAL_TRIAL_NOT_CAPTURABLE,
  EVAL_CAPTURE_NOT_ALLOWED,
  type CaptureCaseInput,
  type EvalCase,
  type EvalExpectation,
  type EvalOutcome,
  type RecordedToolCall,
} from '@neusym/contract-evals';
import {
  CONTEXT_KIND_TOOL_OUTPUT,
  POINT_CONTEXT_BUILD,
  toolContextSource,
  type ContextBuildInput,
} from '@neusym/contract-executor';
import { REDACTOR_PORT, type RedactorPort } from '@neusym/contract-redactor';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import type { ActionExecuteInput, ToolInvocationResult } from '@neusym/contract-tools';
import { captureAllows, captureOf, narrowestCapture, type ContextItem, type RuntimeContext } from '@neusym/sdk';
import {
  BINDINGS,
  CASE_EXISTS,
  CASES,
  MAX_CAS_ATTEMPTS,
  MAX_ERROR_CHARS,
  RECORDING_KIND,
  RECORDINGS,
  RUN_NOT_FOUND,
  SUITE_HELD_OUT_MISMATCH,
  SUITE_KIND,
  SUITE_NAME,
  SUITES,
} from './constants.js';
import { codedError, isCasConflict, resolvedSuiteKind } from './helpers.js';
import { evaluateAnswerScorer } from './scorers.js';
import { outcomeOf, scoreOutcome } from './scoring.js';
import type { EvalBinding, EvalsRuntime, StoredRecording, StoredSuite } from './types.js';

export const redact = (rt: EvalsRuntime, ctx: RuntimeContext, text: string): string => {
  const { handles } = rt;
  const secrets = handles.getPort<RedactorPort>(REDACTOR_PORT);
  return (secrets ? secrets.redactText(ctx, text) : text).slice(0, MAX_ERROR_CHARS);
};
export const redactValue = <T>(rt: EvalsRuntime, ctx: RuntimeContext, value: T): T => {
  const { handles } = rt;
  const secrets = handles.getPort<RedactorPort>(REDACTOR_PORT);
  return secrets ? secrets.redactValue(ctx, value) : value;
};
/** An outcome as a case or report keeps it: the answer redacted. */
export const redactOutcome = (rt: EvalsRuntime, ctx: RuntimeContext, outcome: EvalOutcome): EvalOutcome =>
  outcome.output !== undefined ? { ...outcome, output: redactValue(rt, ctx, outcome.output) } : outcome;

/** The case a replay task is bound to; a task bound to one is a replay whatever context resumes it. */
export const bindingFor = async (rt: EvalsRuntime, ctx: RuntimeContext): Promise<EvalBinding | undefined> =>
  ctx.taskId === undefined ? undefined : (await rt.handles.storeFor(ctx).get<EvalBinding>(BINDINGS, ctx.taskId))?.data;

/**
 * What the model is shown of one tool result: the result as the executor hands it to the
 * `context.build` filters (secret redaction, tenant isolation and DLP, taint), or `undefined` when
 * a filter dropped it. A recording keeps no more than this, so a case never holds data the run's
 * model was kept from (another tenant's, for one).
 */
export const asModelSees = async (
  rt: EvalsRuntime,
  ctx: RuntimeContext,
  input: ActionExecuteInput,
  result: ToolInvocationResult
): Promise<ToolInvocationResult | undefined> => {
  const { handles } = rt;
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
export const recordedToolCalls = async (rt: EvalsRuntime, ctx: RuntimeContext, runId: string): Promise<RecordedToolCall[]> =>
  [...((await rt.handles.storeFor(ctx).get<StoredRecording>(RECORDINGS, runId))?.data.calls ?? [])];

/** Appends one execution to its run's recording, serialized per run within the process. */
export const appendRecording = async (rt: EvalsRuntime, ctx: RuntimeContext, runId: string, call: RecordedToolCall): Promise<void> => {
  const { handles, recordingQueues } = rt;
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

export const listCases = async (rt: EvalsRuntime, ctx: RuntimeContext, suite: string): Promise<EvalCase[]> => {
  const { handles } = rt;
  const docs = await handles.storeFor(ctx).query<EvalCase>(CASES, { index: 'by_suite', values: [suite] });
  return docs.map((d) => d.data).sort((a, b) => a.seq - b.seq);
};

export const captureCase = async (rt: EvalsRuntime, ctx: RuntimeContext, input: CaptureCaseInput): Promise<EvalCase> => {
  const { handles } = rt;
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
  const prompt = redactValue(rt, ctx, task.prompt);
  const contextItems = redactValue(rt, ctx, task.contextItems);
  const baseline = redactOutcome(rt, ctx, outcomeOf(task, run));
  const expect: EvalExpectation = redactValue(rt, ctx, {
    status: 'completed',
    ...(baseline.haltCode !== undefined ? { forbidHaltCodes: [baseline.haltCode] } : {}),
    ...input.expect,
  });
  const recordedTools = await recordedToolCalls(rt, ctx, run.id);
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
      name: input.name !== undefined ? redactValue(rt, ctx, input.name) : `${prompt.slice(0, 60)} (${run.id})`,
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
