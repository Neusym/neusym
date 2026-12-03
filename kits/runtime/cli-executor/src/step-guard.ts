import { HALT_TOKENS_RESERVED } from '@neusym/contract-budget';
import {
  GUARD_COMMIT_CONFLICT,
  HALT_LEASE_LOST,
  POINT_HARNESS_STEP,
  type HarnessStepInput,
} from '@neusym/contract-executor';
import type { TaskRecord } from '@neusym/contract-tasks';
import { snapshot, type CliRun } from './cli-run.js';
import { HALT_REQUEUE_LIMIT_EXCEEDED } from './constants.js';

/**
 * Runs the `harness.step` guards for the run's one step. Returns `undefined` when it may go ahead,
 * otherwise what the task became: requeued on transient token contention (up to
 * `maxTokenRequeues`), halted otherwise. A lost claim throws `LEASE_LOST`.
 */
export const checkStep = async (cliRun: CliRun): Promise<TaskRecord | undefined> => {
  const { ctx, task, run, tasks, step, manifestId, pinnedAgentDef, pinnedReleaseId } = cliRun;
  const { handles, maxTokenRequeues, externalProxyBilling } = cliRun.rt;
  const stepInput: HarnessStepInput = {
    taskId: task.id,
    goalId: task.goalId,
    ...(task.scopeId !== undefined ? { scopeId: task.scopeId } : {}),
    step,
    ...(run.claimEpoch !== undefined ? { claimEpoch: run.claimEpoch } : {}),
    manifestId,
    ...(pinnedAgentDef !== undefined
      ? { agentDefId: pinnedAgentDef.id, agentDefVersion: pinnedAgentDef.version }
      : {}),
    ...(pinnedReleaseId !== undefined ? { releaseId: pinnedReleaseId } : {}),
    ...(externalProxyBilling ? { skipReservation: true } : {}),
  };
  const stepGuard = await handles.runGuards(POINT_HARNESS_STEP, ctx, stepInput);
  if (stepGuard.decision !== 'allow') {
    const haltCode = stepGuard.code ?? 'STEP_DENIED';
    if (haltCode === HALT_LEASE_LOST) {
      throw Object.assign(new Error(stepGuard.reason ?? 'Run lease lost.'), { code: HALT_LEASE_LOST });
    }
    if (haltCode === HALT_TOKENS_RESERVED || haltCode === GUARD_COMMIT_CONFLICT) {
      const requeues = (cliRun.tokenRequeues?.step === step ? cliRun.tokenRequeues.count : 0) + 1;
      if (requeues > maxTokenRequeues) {
        return tasks.transitionTask(ctx, task.id, 'halted', {
          haltCode: HALT_REQUEUE_LIMIT_EXCEEDED,
          haltReason: `Step ${step} was refused ${requeues} times in a row (limit ${maxTokenRequeues}): ${stepGuard.reason ?? haltCode}`,
        });
      }
      cliRun.tokenRequeues = { step, count: requeues };
      await tasks.saveCheckpoint(ctx, run.id, snapshot(cliRun));
      return tasks.transitionTask(ctx, task.id, 'queued', {
        haltCode,
        haltReason: stepGuard.reason,
        requeues,
      });
    }
    return tasks.transitionTask(ctx, task.id, 'halted', {
      haltCode,
      haltReason: stepGuard.reason,
    });
  }
  if (cliRun.tokenRequeues !== undefined) {
    cliRun.tokenRequeues = undefined;
    await tasks.saveCheckpoint(ctx, run.id, snapshot(cliRun));
  }
  return undefined;
};
