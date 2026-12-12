import type { TaskRecord } from '@neusym/contract-tasks';
import { activeProviderLimit, recordProviderLimit } from '@neusym/lib-kit-helpers';
import type { ActiveSpan } from '@neusym/sdk';
import { HALT_REQUEUE_LIMIT_EXCEEDED, HARNESS_KIT } from './constants.js';
import { snapshot, type RunLoop } from './run-loop.js';
import { modelErrorCode } from './state.js';
import { persistUsageCheckpointBestEffort } from './step-guard.js';

/** The model error code a provider's usage or rate limit arrives as (HTTP 429). */
export const MODEL_RATE_LIMITED = 'MODEL_RATE_LIMITED';

/**
 * What a limit is recorded under: the run's model driver, one provider account. A `model-router@1`
 * route fails over between its candidates first; only a limit every candidate met reaches here.
 */
const limitRoute = (loop: RunLoop): string => `model:${loop.model.id}`;

/**
 * Puts the task back in the queue until `untilMs`, keeping its run at the step it was on (its
 * conversation so far is checkpointed; the step runs again on resume): `MODEL_RATE_LIMITED` with
 * `notBefore`, counted apart from other requeues. Past `maxLimitRequeues` the run halts.
 */
const requeueUntil = async (loop: RunLoop, span: ActiveSpan, untilMs: number, reason: string): Promise<TaskRecord> => {
  const { task, run, tasks } = loop;
  const stepCtx = span.ctx;
  const count = (loop.limitRequeues ?? 0) + 1;
  if (count > loop.rt.maxLimitRequeues) {
    span.setAttributes({ outcome: 'halted' });
    span.setError(HALT_REQUEUE_LIMIT_EXCEEDED);
    return tasks.transitionTask(stepCtx, task.id, 'halted', {
      haltCode: HALT_REQUEUE_LIMIT_EXCEEDED,
      haltReason: `Run waited for a model provider limit ${count - 1} times (limit ${loop.rt.maxLimitRequeues}): ${reason}`,
    });
  }
  loop.limitRequeues = count;
  await tasks.saveCheckpoint(stepCtx, run.id, snapshot(loop));
  span.setAttributes({ outcome: 'requeued', haltCode: MODEL_RATE_LIMITED, requeues: count });
  return tasks.transitionTask(stepCtx, task.id, 'queued', {
    haltCode: MODEL_RATE_LIMITED,
    haltReason: reason,
    requeues: count,
    notBefore: new Date(untilMs).toISOString(),
  });
};

/**
 * Before a step calls its model: a limit another run met on this model driver still holds, so the
 * run waits it out without calling (a limit costs one refused call, not one per queued task).
 */
export const waitForKnownModelLimit = async (loop: RunLoop, span: ActiveSpan): Promise<TaskRecord | undefined> => {
  const known = await activeProviderLimit(loop.rt.handles.storeFor(span.ctx), span.ctx, limitRoute(loop));
  if (known === undefined) return undefined;
  return requeueUntil(
    loop,
    span,
    known.untilMs,
    `Model driver "${loop.model.id}" met a provider limit (run "${known.runId}"); runs for it wait until ${new Date(known.untilMs).toISOString()}.`
  );
};

/**
 * After a step's model call threw: a provider limit (`MODEL_RATE_LIMITED`, with the provider's
 * `Retry-After` as `retryAfterMs` when it sent one) is recorded for the driver and the run waits
 * for the reset in the queue, instead of failing and using up the worker pool's attempts.
 * Undefined for any other error, which the caller rethrows.
 */
export const requeueForModelLimit = async (loop: RunLoop, span: ActiveSpan, err: unknown): Promise<TaskRecord | undefined> => {
  if (modelErrorCode(err) !== MODEL_RATE_LIMITED) return undefined;
  const { task, run } = loop;
  const stepCtx = span.ctx;
  await persistUsageCheckpointBestEffort(loop, stepCtx);
  const retryAfterRaw = (err as { retryAfterMs?: unknown } | null)?.retryAfterMs;
  const retryAfterMs = typeof retryAfterRaw === 'number' && Number.isFinite(retryAfterRaw) && retryAfterRaw >= 0 ? retryAfterRaw : undefined;
  const untilMs = await recordProviderLimit(loop.rt.handles.storeFor(stepCtx), stepCtx, {
    adapter: limitRoute(loop),
    signal: MODEL_RATE_LIMITED,
    ...(retryAfterMs !== undefined ? { resetsAtMs: stepCtx.nowMs() + retryAfterMs } : {}),
    waitMs: loop.rt.limitWaitMs,
    maxWaitMs: loop.rt.maxLimitWaitMs,
    code: MODEL_RATE_LIMITED,
    source: HARNESS_KIT.id,
    taskId: task.id,
    runId: run.id,
    ...(task.goalId !== undefined ? { goalId: task.goalId } : {}),
    ...(task.scopeId !== undefined ? { scopeId: task.scopeId } : {}),
  });
  return requeueUntil(
    loop,
    span,
    untilMs,
    `Model driver "${loop.model.id}" refused step ${loop.step} for a provider limit; the run waits until ${new Date(untilMs).toISOString()}.`
  );
};
