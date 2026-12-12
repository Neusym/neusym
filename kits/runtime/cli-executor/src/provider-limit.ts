import { CODE_CLI_PROVIDER_LIMIT, type CliProviderLimit } from '@neusym/contract-cli-harness';
import { EVENT_MODEL_LIMIT_REACHED, type ModelLimitReachedPayload } from '@neusym/contract-executor';
import type { TaskRecord } from '@neusym/contract-tasks';
import { withCasRetry } from '@neusym/lib-kit-helpers';
import { sha256Hex } from '@neusym/sdk';
import { snapshot, type CliRun } from './cli-run.js';
import { CLI_EXECUTOR_KIT, HALT_REQUEUE_LIMIT_EXCEEDED, PROVIDER_LIMITS_COLLECTION } from './constants.js';

/**
 * A provider limit an adapter met, kept per tenant in `provider_limits` (one document per adapter):
 * until `untilMs`, no run for the adapter opens a session. A limit costs one failed turn, not one
 * per queued task.
 */
export interface StoredProviderLimit {
  readonly adapter: string;
  /** Runs for the adapter wait until then (epoch ms). */
  readonly untilMs: number;
  /** When the provider said the limit resets (epoch ms), when it said. */
  readonly resetsAtMs?: number;
  /** When this limit was first met (epoch ms). */
  readonly sinceMs: number;
  readonly signal: string;
  readonly taskId: string;
  readonly runId: string;
}

/** The shortest wait a limit imposes: a reset time already past (clock skew) still waits this long. */
const MIN_LIMIT_WAIT_MS = 1_000;

const limitDocId = (adapter: string): string => `limit_${sha256Hex(adapter).slice(0, 32)}`;

/** The limit known for the run's adapter while it still holds, else undefined. */
export const activeProviderLimit = async (cliRun: CliRun): Promise<StoredProviderLimit | undefined> => {
  const { ctx } = cliRun;
  const { handles, adapter } = cliRun.rt;
  const doc = await handles.storeFor(ctx).get<StoredProviderLimit>(PROVIDER_LIMITS_COLLECTION, limitDocId(adapter));
  return doc !== undefined && doc.data.untilMs > ctx.nowMs() ? doc.data : undefined;
};

/**
 * Records the limit the run met and returns until when runs for the adapter wait. The first run to
 * meet a limit (none known, or the known one has passed) publishes `model.limit_reached` in the same
 * commit as the record, so a limit is announced once however many runs meet it at the same time; a
 * later run that meets it extends the wait when its reset time is later.
 */
export const recordProviderLimit = async (cliRun: CliRun, limit: CliProviderLimit): Promise<number> => {
  const { ctx, task, run } = cliRun;
  const { handles, adapter, limitWaitMs, maxLimitWaitMs } = cliRun.rt;
  const store = handles.storeFor(ctx);
  const id = limitDocId(adapter);
  return withCasRetry({ attempts: 5, seed: `${run.id}:${id}` }, async () => {
    const nowMs = ctx.nowMs();
    const wanted = limit.resetsAtMs ?? nowMs + limitWaitMs;
    const untilMs = Math.min(nowMs + maxLimitWaitMs, Math.max(nowMs + MIN_LIMIT_WAIT_MS, wanted));
    const existing = await store.get<StoredProviderLimit>(PROVIDER_LIMITS_COLLECTION, id);
    const ongoing = existing !== undefined && existing.data.untilMs > nowMs ? existing.data : undefined;
    if (ongoing !== undefined && ongoing.untilMs >= untilMs) return ongoing.untilMs;
    const next: StoredProviderLimit = {
      adapter,
      untilMs,
      ...(limit.resetsAtMs !== undefined ? { resetsAtMs: limit.resetsAtMs } : {}),
      sinceMs: ongoing?.sinceMs ?? nowMs,
      signal: limit.signal,
      taskId: task.id,
      runId: run.id,
    };
    const payload: ModelLimitReachedPayload = {
      taskId: task.id,
      runId: run.id,
      ...(task.goalId !== undefined ? { goalId: task.goalId } : {}),
      ...(task.scopeId !== undefined ? { scopeId: task.scopeId } : {}),
      adapter,
      code: CODE_CLI_PROVIDER_LIMIT,
      ...(limit.resetsAtMs !== undefined ? { resetsAt: new Date(limit.resetsAtMs).toISOString() } : {}),
      waitUntil: new Date(untilMs).toISOString(),
    };
    await store.commit({
      writes: [
        {
          kind: 'put',
          collection: PROVIDER_LIMITS_COLLECTION,
          id,
          data: next as unknown as Record<string, unknown>,
          expectedVersion: existing?.version ?? 0,
        },
      ],
      ...(ongoing === undefined
        ? { events: [{ type: EVENT_MODEL_LIMIT_REACHED, source: CLI_EXECUTOR_KIT.id, traceId: ctx.traceId, payload }] }
        : {}),
    });
    return untilMs;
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
