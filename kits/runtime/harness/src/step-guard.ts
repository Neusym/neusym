import { HALT_TOKENS_RESERVED } from '@neusym/contract-budget';
import {
  GUARD_COMMIT_CONFLICT,
  HALT_LEASE_LOST,
  POINT_HARNESS_STEP,
  type HarnessStepInput,
} from '@neusym/contract-executor';
import type { TaskRecord } from '@neusym/contract-tasks';
import { isFenceStale } from '@neusym/lib-kit-helpers';
import type { ActiveSpan, RuntimeContext } from '@neusym/sdk';
import { HALT_REQUEUE_LIMIT_EXCEEDED } from './constants.js';
import { snapshot, type RunLoop } from './run-loop.js';
import type { StepPricing } from './types.js';

/** Saves the run's checkpoint so its usage so far is kept, unless the run's claim was lost (`FENCE_STALE`). */
export const persistUsageCheckpointBestEffort = async (loop: RunLoop, saveCtx: RuntimeContext): Promise<void> => {
  const { tasks, run } = loop;
  if (loop.totalModelCalls === 0) return;
  try {
    await tasks.saveCheckpoint(saveCtx, run.id, snapshot(loop));
  } catch (err) {
    if (isFenceStale(err)) throw err;
  }
};

const stepGuardInput = (
  loop: RunLoop,
  currentStep: number,
  estimatedInputTokens: number,
  pricing: StepPricing
): HarnessStepInput => {
  const { task, run, pinnedAgentDef, pinnedReleaseId } = loop;
  const { externalProxyBilling } = loop.rt;
  return {
    taskId: task.id,
    goalId: task.goalId,
    ...(task.scopeId !== undefined ? { scopeId: task.scopeId } : {}),
    step: currentStep,
    ...(run.claimEpoch !== undefined ? { claimEpoch: run.claimEpoch } : {}),
    ...(loop.manifestId !== undefined ? { manifestId: loop.manifestId } : {}),
    ...(pinnedAgentDef !== undefined ? { agentDefId: pinnedAgentDef.id, agentDefVersion: pinnedAgentDef.version } : {}),
    ...(pinnedReleaseId !== undefined ? { releaseId: pinnedReleaseId } : {}),
    estimatedInputTokens,
    ...(pricing.prices !== undefined ? { modelPrices: pricing.prices } : {}),
    ...(pricing.unpriced ? { modelUnpriced: true } : {}),
    ...(externalProxyBilling ? { skipReservation: true } : {}),
  };
};

/** Fails the task with `haltCode`, keeping the run's usage. */
export const failStep = async (loop: RunLoop, span: ActiveSpan, haltCode: string, haltReason: string): Promise<TaskRecord> => {
  const { task, tasks } = loop;
  await persistUsageCheckpointBestEffort(loop, span.ctx);
  span.setAttributes({ outcome: 'failed' });
  span.setError(haltCode);
  return tasks.transitionTask(span.ctx, task.id, 'failed', { haltCode, haltReason });
};

/**
 * Runs the `harness.step` guards (step budget, kill switch, release compat, plan progress) for a
 * step, including the synthesis step (review #48). Returns `undefined` when the step may go ahead,
 * otherwise what the task became: requeued on transient token contention, halted otherwise.
 * `estimatedInputTokens` is what the step's model call is expected to read (§7 #13).
 */
export const checkStep = async (
  loop: RunLoop,
  span: ActiveSpan,
  estimatedInputTokens: number,
  pricing: StepPricing
): Promise<TaskRecord | undefined> => {
  const { task, run, tasks } = loop;
  const { handles, maxTokenRequeues } = loop.rt;
  const stepCtx = span.ctx;
  const stepGuard = await handles.runGuards(
    POINT_HARNESS_STEP,
    stepCtx,
    stepGuardInput(loop, loop.step, estimatedInputTokens, pricing)
  );
  if (stepGuard.decision === 'allow') {
    // The step went ahead: contention before it no longer counts toward the requeue limit.
    // review #51: saved now, so a model call that throws does not leave the old count behind.
    if (loop.tokenRequeues !== undefined) {
      loop.tokenRequeues = undefined;
      await tasks.saveCheckpoint(stepCtx, run.id, snapshot(loop));
    }
    return undefined;
  }
  const haltCode = stepGuard.code ?? 'STEP_DENIED';
  if (haltCode === HALT_LEASE_LOST) {
    span.setAttributes({ outcome: 'lease_lost', code: HALT_LEASE_LOST });
    span.setError(HALT_LEASE_LOST);
    throw Object.assign(new Error(stepGuard.reason ?? 'Run lease lost.'), { code: HALT_LEASE_LOST });
  }
  // Transient contention from concurrent sibling runs (tokens they reserved, or a guard commit
  // that kept losing compare-and-set races on a shared ledger): requeue with the current
  // checkpoint intact instead of permanently halting the task, counting the requeues in the
  // checkpoint (the worker backs off longer each time) up to `maxTokenRequeues`.
  if (haltCode === HALT_TOKENS_RESERVED || haltCode === GUARD_COMMIT_CONFLICT) {
    const requeues = (loop.tokenRequeues?.step === loop.step ? loop.tokenRequeues.count : 0) + 1;
    if (requeues > maxTokenRequeues) {
      span.setAttributes({ outcome: 'halted' });
      span.setError(HALT_REQUEUE_LIMIT_EXCEEDED);
      return tasks.transitionTask(stepCtx, task.id, 'halted', {
        haltCode: HALT_REQUEUE_LIMIT_EXCEEDED,
        haltReason: `Step ${loop.step} was refused ${requeues} times in a row because other runs held the tokens or cost its model call needed (limit ${maxTokenRequeues} requeues): ${stepGuard.reason ?? haltCode}`,
      });
    }
    loop.tokenRequeues = { step: loop.step, count: requeues };
    await tasks.saveCheckpoint(stepCtx, run.id, snapshot(loop));
    span.setAttributes({ outcome: 'requeued', haltCode, requeues });
    return tasks.transitionTask(stepCtx, task.id, 'queued', {
      haltCode,
      haltReason: stepGuard.reason,
      requeues,
    });
  }
  span.setAttributes({ outcome: 'halted', code: haltCode });
  span.setError(haltCode);
  return tasks.transitionTask(stepCtx, task.id, 'halted', {
    haltCode,
    haltReason: stepGuard.reason,
  });
};
