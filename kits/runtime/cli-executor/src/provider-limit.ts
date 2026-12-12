import { CODE_CLI_PROVIDER_LIMIT, type CliProviderLimit } from '@neusym/contract-cli-harness';
import type { TaskRecord } from '@neusym/contract-tasks';
import {
  activeProviderLimit as readActiveLimit,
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
  return writeLimit(handles.storeFor(ctx), ctx, {
    adapter,
    signal: limit.signal,
    ...(limit.resetsAtMs !== undefined ? { resetsAtMs: limit.resetsAtMs } : {}),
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
