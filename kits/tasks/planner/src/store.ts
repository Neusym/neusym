import { budgetScopeFor } from '@neusym/contract-budget';
import {
  CODE_PLAN_TRIAL_DENIED,
  EVENT_PLAN_BUDGET_EXHAUSTED,
  EVENT_PLAN_COMPLETED,
  EVENT_PLAN_STEP_FAILED,
  HALT_PLAN_REVISED,
  PLAN_BUDGET_BLOCKED,
  PLAN_EVENT_DEPTH_EXCEEDED,
  PLAN_BUDGET_LIMIT_EXCEEDED,
  type PlanBudgetExhaustedPayload,
  type PlanCompletedPayload,
  type PlanRecord,
  type PlanStepFailedPayload,
} from '@neusym/contract-planner';
import { isTerminalTaskStatus } from '@neusym/contract-tasks';
import type { RuntimeContext } from '@neusym/sdk';
import { MAX_CAS_RETRIES, PLANNER_KIT, PLANS_COLLECTION } from './constants.js';
import { codedError, isCasConflict } from './helpers.js';
import type { PlannerRuntime } from './types.js';

export const hasBudgetCapacity = async (rt: PlannerRuntime, ctx: RuntimeContext, goalId: string): Promise<boolean> => {
  const { budget } = rt;
  if (await budget.isKillSwitchEnabled(ctx)) return false;
  const scopeId = budgetScopeFor({ goalId });
  if (!scopeId) return true;
  const ledger = await budget.getScopeBudget(ctx, scopeId);
  if (!ledger) return true;
  const l = ledger.limits;
  if (l.maxSteps !== undefined && ledger.usedSteps >= l.maxSteps) return false;
  if (l.maxActions !== undefined && ledger.usedActions >= l.maxActions) return false;
  if (l.maxTokens !== undefined && ledger.usedTokens >= l.maxTokens) return false;
  if (l.maxCostUsd !== undefined && ledger.usedCostUsd >= l.maxCostUsd) return false;
  if (
    l.maxDurationMs !== undefined &&
    ledger.firstActivityAtMs !== undefined &&
    ctx.nowMs() - ledger.firstActivityAtMs >= l.maxDurationMs
  ) {
    return false;
  }
  return true;
};

export const planTransitionEvents = (
  rt: PlannerRuntime,
  ctx: RuntimeContext,
  prev: PlanRecord,
  next: PlanRecord
): Array<{ type: string; source: string; traceId: string; payload: unknown }> => {
  const { maxSubtasksPerGoal } = rt;
  const events: Array<{ type: string; source: string; traceId: string; payload: unknown }> = [];
  const prevStepStatus = new Map(prev.steps.map((s) => [s.id, s.status]));
  for (const step of next.steps) {
    if (step.status === 'failed' && prevStepStatus.get(step.id) !== 'failed') {
      const payload: PlanStepFailedPayload = {
        planId: next.id,
        goalId: next.goalId,
        stepId: step.id,
        ...(step.taskId !== undefined ? { taskId: step.taskId } : {}),
        ...(step.failureCode !== undefined ? { failureCode: step.failureCode } : {}),
      };
      events.push({ type: EVENT_PLAN_STEP_FAILED, source: PLANNER_KIT.id, traceId: ctx.traceId, payload });
    }
  }
  if (prev.status !== 'completed' && next.status === 'completed') {
    const payload: PlanCompletedPayload = {
      planId: next.id,
      goalId: next.goalId,
      stepsCount: next.steps.length,
    };
    events.push({ type: EVENT_PLAN_COMPLETED, source: PLANNER_KIT.id, traceId: ctx.traceId, payload });
  }
  const budgetHalt =
    next.haltCode === PLAN_BUDGET_LIMIT_EXCEEDED ||
    next.haltCode === PLAN_BUDGET_BLOCKED ||
    next.haltCode === PLAN_EVENT_DEPTH_EXCEEDED
      ? next.haltCode
      : undefined;
  if (budgetHalt !== undefined && prev.haltCode !== budgetHalt) {
    const payload: PlanBudgetExhaustedPayload = {
      planId: next.id,
      goalId: next.goalId,
      goalKind: next.goalKind,
      subtasksCreated: next.subtasksCreated,
      maxSubtasksPerGoal,
      haltCode: budgetHalt,
    };
    events.push({ type: EVENT_PLAN_BUDGET_EXHAUSTED, source: PLANNER_KIT.id, traceId: ctx.traceId, payload });
  }
  return events;
};

export const mutatePlan = async (
  rt: PlannerRuntime,
  ctx: RuntimeContext,
  planId: string,
  transform: (current: PlanRecord) => PlanRecord | undefined,
  /** `withoutEvents`: commit the change alone (when the kernel would refuse its events). */
  options?: { readonly withoutEvents?: boolean }
): Promise<PlanRecord | undefined> => {
  const { handles } = rt;
  const store = handles.storeFor(ctx);
  for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
    const doc = await store.get<PlanRecord>(PLANS_COLLECTION, planId);
    if (!doc) return undefined;
    const next = transform(doc.data);
    if (!next) return doc.data;
    const transitionEvents = options?.withoutEvents === true ? [] : planTransitionEvents(rt, ctx, doc.data, next);
    try {
      await store.commit({
        writes: [
          {
            kind: 'put',
            collection: PLANS_COLLECTION,
            id: planId,
            data: next as unknown as Record<string, unknown>,
            expectedVersion: doc.version,
          },
        ],
        ...(transitionEvents.length > 0 ? { events: transitionEvents } : {}),
      });
      return next;
    } catch (err) {
      if (!isCasConflict(err) || attempt + 1 >= MAX_CAS_RETRIES) throw err;
    }
  }
  throw codedError('CAS_CONFLICT', `Could not update plan "${planId}" after concurrent modifications.`);
};

export const pickActiveOrLatestPlanForGoal = (plans: readonly PlanRecord[]): PlanRecord | undefined => {
  const open = plans.find((p) => p.status === 'active' || p.status === 'paused');
  if (open) return open;
  return plans[plans.length - 1];
};

export const haltTaskBestEffort = async (
  rt: PlannerRuntime,
  ctx: RuntimeContext,
  taskId: string,
  reason: string,
  haltCode: string = HALT_PLAN_REVISED
): Promise<void> => {
  const { tasks } = rt;
  try {
    const current = await tasks.getTask(ctx, taskId);
    if (!current || isTerminalTaskStatus(current.status)) return;
    await tasks.transitionTask(ctx, taskId, 'halted', {
      haltCode,
      haltReason: reason,
    });
  } catch {
    // Tolerate concurrent task transitions.
  }
};

export const cancelPendingTimer = async (rt: PlannerRuntime, ctx: RuntimeContext, timerId: string | undefined): Promise<void> => {
  const { scheduler } = rt;
  if (!timerId) return;
  try {
    await scheduler.cancelTimer(ctx, timerId);
  } catch {
    // Already fired or removed.
  }
};

/**
 * Refuses plan mutations from a live sandbox trial task: a plan's timers and later steps run
 * outside the trial task's context and would create unmarked production tasks charged to a
 * production goal's budget.
 */
export const assertNotTrialContext = async (rt: PlannerRuntime, ctx: RuntimeContext): Promise<void> => {
  const { tasks } = rt;
  if (ctx.taskId === undefined) return;
  const callerTask = await tasks.getTask(ctx, ctx.taskId);
  if (callerTask?.evalTrial !== undefined) {
    throw codedError(
      CODE_PLAN_TRIAL_DENIED,
      `Sandbox trial task "${callerTask.id}" (evalRun "${callerTask.evalTrial.evalRunId}") cannot create, revise, or modify goal plans.`
    );
  }
};
