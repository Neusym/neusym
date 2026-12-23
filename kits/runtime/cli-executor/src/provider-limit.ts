import { CODE_CLI_PROVIDER_LIMIT, type CliProviderLimit } from '@neusym/contract-cli-harness';
import { EVENT_MODEL_LIMIT_REACHED, type ModelLimitReachedPayload } from '@neusym/contract-executor';
import type { TaskRecord } from '@neusym/contract-tasks';
import {
  activeProviderLimit as readActiveLimit,
  MIN_PROVIDER_LIMIT_WAIT_MS,
  readableResetTime,
  recordProviderLimit as writeLimit,
  type StoredProviderLimit,
} from '@neusym/lib-kit-helpers';
import { snapshot, type CliRun } from './cli-run.js';
import { CLI_EXECUTOR_KIT, HALT_REQUEUE_LIMIT_EXCEEDED } from './constants.js';

/**
 * The limit known for the run's adapter while it still holds, else undefined (kept per tenant in
 * `provider_limits`, see `@neusym/lib-kit-helpers`): until it passes, no run for the adapter opens a
 * session, so a limit costs one failed turn, not one per queued task.
 */
export const activeProviderLimit = (cliRun: CliRun): Promise<StoredProviderLimit | undefined> =>
  readActiveLimit(cliRun.rt.handles.storeFor(cliRun.ctx), cliRun.ctx, cliRun.rt.adapter);

/**
 * Records the limit the run met and returns until when runs for the adapter wait; the first run to
 * meet a limit publishes `model.limit_reached` with the record, once per limit.
 */
export const recordProviderLimit = (cliRun: CliRun, limit: CliProviderLimit): Promise<number> => {
  const { ctx, task, run } = cliRun;
  const { handles, adapter, limitWaitMs, maxLimitWaitMs } = cliRun.rt;
  const resetsAtMs = resetTimeOf(limit, ctx.nowMs());
  return writeLimit(handles.storeFor(ctx), ctx, {
    adapter,
    signal: limit.signal,
    ...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
    waitMs: limitWaitMs,
    maxWaitMs: maxLimitWaitMs,
    code: CODE_CLI_PROVIDER_LIMIT,
    source: CLI_EXECUTOR_KIT.id,
    taskId: task.id,
    runId: run.id,
    ...(task.goalId !== undefined ? { goalId: task.goalId } : {}),
    ...(task.scopeId !== undefined ? { scopeId: task.scopeId } : {}),
  });
};

/** When `limit` resets (epoch ms) by the executor's clock, when it said. */
const resetTimeOf = (limit: CliProviderLimit, nowMs: number): number | undefined =>
  readableResetTime(limit.resetsAtMs ?? (limit.resetsInMs !== undefined ? nowMs + Math.max(0, limit.resetsInMs) : undefined));

/**
 * The wait for a limit the agent's own reply announced (`fromReplyText`), and its `model.limit_reached`
 * event. Nothing is written to `provider_limits`: a model can be talked into writing such a notice,
 * so it may hold back its own task, never the adapter's other runs. The wait is bounded as any
 * limit's is (`limitWaitMs` without a reset time, never more than `maxLimitWaitMs`), and the requeue
 * that follows counts toward `maxLimitRequeues`.
 */
export const holdForReplyTextLimit = async (cliRun: CliRun, limit: CliProviderLimit): Promise<number> => {
  const { ctx, task, run } = cliRun;
  const { handles, adapter, limitWaitMs, maxLimitWaitMs } = cliRun.rt;
  const nowMs = ctx.nowMs();
  const resetsAtMs = resetTimeOf(limit, nowMs);
  const untilMs = Math.min(nowMs + maxLimitWaitMs, Math.max(nowMs + MIN_PROVIDER_LIMIT_WAIT_MS, resetsAtMs ?? nowMs + limitWaitMs));
  const payload: ModelLimitReachedPayload = {
    taskId: task.id,
    runId: run.id,
    ...(task.goalId !== undefined ? { goalId: task.goalId } : {}),
    ...(task.scopeId !== undefined ? { scopeId: task.scopeId } : {}),
    adapter,
    code: CODE_CLI_PROVIDER_LIMIT,
    ...(resetsAtMs !== undefined ? { resetsAt: new Date(resetsAtMs).toISOString() } : {}),
    waitUntil: new Date(untilMs).toISOString(),
    fromReplyText: true,
  };
  await handles.storeFor(ctx).commit({
    events: [{ type: EVENT_MODEL_LIMIT_REACHED, source: CLI_EXECUTOR_KIT.id, traceId: ctx.traceId, payload }],
  });
  return untilMs;
};

/**
 * Puts the task back in the queue until `untilMs`, keeping its run (no step taken, nothing saved
 * from a session): `CLI_PROVIDER_LIMIT` with `notBefore`, counted apart from other requeues. Past
 * `maxLimitRequeues` such requeues of the run it halts with `REQUEUE_LIMIT_EXCEEDED`.
 */
export const requeueForProviderLimit = async (cliRun: CliRun, untilMs: number, reason: string): Promise<TaskRecord> => {
  const { ctx, task, run, tasks } = cliRun;
  const { maxLimitRequeues } = cliRun.rt;
  const count = (cliRun.limitRequeues ?? 0) + 1;
  if (count > maxLimitRequeues) {
    return tasks.transitionTask(ctx, task.id, 'halted', {
      haltCode: HALT_REQUEUE_LIMIT_EXCEEDED,
      haltReason: `Run waited for a provider limit ${count - 1} times (limit ${maxLimitRequeues}): ${reason}`,
    });
  }
  cliRun.limitRequeues = count;
  await tasks.saveCheckpoint(ctx, run.id, snapshot(cliRun));
  return tasks.transitionTask(ctx, task.id, 'queued', {
    haltCode: CODE_CLI_PROVIDER_LIMIT,
    haltReason: reason,
    requeues: count,
    notBefore: new Date(untilMs).toISOString(),
  });
};
