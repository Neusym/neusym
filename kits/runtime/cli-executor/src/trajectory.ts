import {
  CODE_CAPTURE_INSUFFICIENT,
  CODE_REDACTOR_UNAVAILABLE,
  CODE_TRAJECTORY_EVAL_RUN_FORBIDDEN,
  TRAJECTORY_FORMAT,
  type RunTrajectoryRecord,
} from '@neusym/contract-executor';
import { REDACTOR_PORT, type RedactorPort } from '@neusym/contract-redactor';
import { TASKS_PORT, type TasksPort } from '@neusym/contract-tasks';
import { captureAllows, captureOf, type RuntimeContext } from '@neusym/sdk';
import { readState } from './parsing.js';
import type { CliExecutorRuntime } from './types.js';

function codedError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

/**
 * Exports one CLI executor run's redacted tool-call summary, active harness refs, observations,
 * usage, and stream artifact digest without exposing raw unredacted container logs.
 */
export async function exportCliTrajectory(
  rt: CliExecutorRuntime,
  ctx: RuntimeContext,
  runId: string,
  allowEvalAndNonLive: boolean
): Promise<RunTrajectoryRecord | undefined> {
  if (!captureAllows(captureOf(ctx), 'content')) {
    throw codedError(
      CODE_CAPTURE_INSUFFICIENT,
      `Trajectory export requires capture "content", got "${captureOf(ctx)}".`
    );
  }
  const tasks = rt.handles.requirePort<TasksPort>(TASKS_PORT);
  const run = await tasks.getRun(ctx, runId);
  if (!run || run.tenantId !== ctx.tenantId) return undefined;
  const task = await tasks.getTask(ctx, run.taskId);
  if (!task || task.tenantId !== ctx.tenantId) return undefined;

  const taskCapture = task.capture ?? 'content';
  if (!captureAllows(taskCapture, 'content')) {
    throw codedError(
      CODE_CAPTURE_INSUFFICIENT,
      `Task "${task.id}" was captured at "${taskCapture}" and cannot export content trajectories.`
    );
  }

  const mode = task.mode ?? 'live';
  if (!allowEvalAndNonLive && (mode !== 'live' || task.evalTrial !== undefined)) {
    throw codedError(
      CODE_TRAJECTORY_EVAL_RUN_FORBIDDEN,
      `Run "${runId}" is a non-live or evaluation run and cannot be exported through exportRunTrajectory.`
    );
  }

  const state = readState(run.checkpoint);
  if (!state) return undefined;

  const redactor = rt.handles.getPort<RedactorPort>(REDACTOR_PORT);
  if (!redactor) {
    throw codedError(
      CODE_REDACTOR_UNAVAILABLE,
      'Trajectory export requires redactor@1 to scrub secrets and refuses to export unredacted content.'
    );
  }
  await redactor.warmTenant(ctx);
  const scrub = <T>(value: T): T => redactor.redactValue(ctx, value);

  const usage = run.checkpoint.usage ?? {
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    modelCalls: 0,
    modelIds: [],
  };
  const sessionId = task.sessionId ?? ctx.sessionId;
  const evalRunId = task.evalTrial?.evalRunId;
  const manifestId = run.checkpoint.manifestId;
  const agentDefId = run.checkpoint.agentDefId;
  const releaseId = run.checkpoint.releaseId;
  const haltCode = task.haltCode;

  return {
    format: TRAJECTORY_FORMAT,
    tenantId: ctx.tenantId,
    runId: run.id,
    taskId: task.id,
    ...(state.traceId !== undefined ? { traceId: state.traceId } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(manifestId !== undefined ? { manifestId } : {}),
    ...(agentDefId !== undefined ? { agentDefId } : {}),
    ...(releaseId !== undefined ? { releaseId } : {}),
    mode,
    ...(evalRunId !== undefined ? { evalRunId } : {}),
    capture: taskCapture,
    tainted: run.checkpoint.tainted,
    status: task.status,
    ...(haltCode !== undefined ? { haltCode } : {}),
    activeHarnessRefs: [...(state.activeHarnessRefs ?? [])],
    messages: [],
    observations: scrub([...(run.checkpoint.observations ?? [])]),
    ...(state.cliToolCalls && state.cliToolCalls.length > 0
      ? { cliToolCalls: scrub([...state.cliToolCalls]) }
      : {}),
    ...(state.liveUpdates && state.liveUpdates.length > 0 ? { cliLiveUpdates: scrub([...state.liveUpdates]) } : {}),
    ...(state.replyFollowUps && state.replyFollowUps.length > 0
      ? { cliReplyFollowUps: scrub([...state.replyFollowUps]) }
      : {}),
    ...(state.streamBlobSha256 !== undefined ? { streamBlobSha256: state.streamBlobSha256 } : {}),
    usage: {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      costUsd: usage.costUsd,
      modelCalls: usage.modelCalls,
      modelIds: [...(usage.modelIds ?? [])],
    },
  };
}
