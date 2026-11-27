import { CONVERGENCE_PORT, type ConvergencePort } from '@nsym/contract-convergence';
import {
  PLAN_BUDGET_LIMIT_EXCEEDED,
  PLAN_STEP_FAILED,
  PLAN_STEP_STALLED,
  type PlanRecord,
  type PlanStatus,
  type PlanStep,
  type PlanStepFailure,
} from '@nsym/contract-planner';
import { SECRETS_PORT, type SecretsPort } from '@nsym/contract-secrets';
import { isTerminalTaskStatus, type TaskChangedPayload } from '@nsym/contract-tasks';
import { sha256Hex, type RuntimeContext } from '@nsym/sdk';
import { MAX_CAS_RETRIES, MAX_RETRY_REASON_CHARS, PLANS_COLLECTION } from '../constants.js';
import { isCasConflict } from '../helpers.js';
import { hasBudgetCapacity, mutatePlan, planTransitionEvents } from '../store.js';
import type { PlannerRuntime } from '../types.js';
import { loadRetryFailureDetail } from './context-refs.js';
import { activeIdsOf, causalRerunSet, readyStepIndices, resetStepToPending, withActiveIds } from './dag.js';
import { spawnCheckOrStepTask } from './dispatch.js';
import { isNoActionOutput } from './validation.js';

export const handleTaskCompletedOrEnded = async (rt: PlannerRuntime, ctx: RuntimeContext, payload: TaskChangedPayload): Promise<void> => {
  const { handles, goals, tasks, scheduler, maxSubtasksPerGoal, defaultCheckIntervalMs } = rt;
  if (!isTerminalTaskStatus(payload.status)) return;
  const store = handles.storeFor(ctx);
  const candidates =
    payload.goalId !== undefined
      ? await store.query<PlanRecord>(PLANS_COLLECTION, { index: 'by_goal', values: [payload.goalId] })
      : await store.query<PlanRecord>(PLANS_COLLECTION, { index: 'by_status', values: ['active'] });

  // Match active task, or already-recorded step/lastTaskId for redelivery safety.
  const matched =
    candidates.find((d) => activeIdsOf(d.data).includes(payload.taskId))?.data ??
    candidates.find(
      (d) =>
        d.data.goalKind === 'finite' &&
        d.data.steps.some((s) => s.taskId === payload.taskId && (s.status === 'completed' || s.status === 'failed'))
    )?.data ??
    candidates.find((d) => activeIdsOf(d.data).length === 0 && d.data.lastTaskId === payload.taskId)?.data;
  if (!matched) return;

  const task = await tasks.getTask(ctx, payload.taskId);
  const now = ctx.nowIso();
  const secrets = handles.getPort<SecretsPort>(SECRETS_PORT);
  const safeHaltReason =
    task?.haltReason !== undefined
      ? (secrets ? secrets.redactText(ctx, task.haltReason) : task.haltReason).slice(0, MAX_RETRY_REASON_CHARS)
      : undefined;
  const failedStepForRetry =
    matched.goalKind === 'finite' && payload.status !== 'completed'
      ? matched.steps.find(
          (s) => s.taskId === payload.taskId && s.retry !== undefined && (s.attempt ?? 1) < s.retry.maxAttempts
        )
      : undefined;
  const mayRetry = failedStepForRetry !== undefined;
  const failureDetail = mayRetry ? await loadRetryFailureDetail(rt, ctx, payload.taskId) : undefined;
  let stalledByConvergence = false;
  if (mayRetry && failedStepForRetry !== undefined) {
    const convergence = handles.getPort<ConvergencePort>(CONVERGENCE_PORT);
    if (convergence) {
      const conv = await convergence.recordAttempt(ctx, {
        scopeId: matched.goalId,
        attemptKey: `task:${payload.taskId}`,
        taskId: payload.taskId,
        stepId: failedStepForRetry.id,
        expected: failedStepForRetry.title,
        saw: safeHaltReason ?? task?.haltCode ?? payload.status,
        stageReached: failedStepForRetry.id,
        failureSignatures: [
          task?.haltCode ?? payload.status,
          ...(failureDetail !== undefined ? [sha256Hex(failureDetail).slice(0, 16)] : []),
        ],
        ...(task?.haltCode !== undefined ? { haltCode: task.haltCode } : {}),
      });
      if (conv.status === 'stalled') {
        stalledByConvergence = true;
      }
    }
  }

  let transitioned: PlanRecord | undefined;
  for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
    const doc = await store.get<PlanRecord>(PLANS_COLLECTION, matched.id);
    if (!doc) return;
    const curr = doc.data;
    const currActive = activeIdsOf(curr);

    if (curr.goalKind === 'finite') {
      const stepIdx = curr.steps.findIndex((s) => s.taskId === payload.taskId);
      if (stepIdx < 0) return;
      const step = curr.steps[stepIdx]!;
      // Redelivery of an already recorded step end: do not double-transition.
      if (step.status !== 'running' && !currActive.includes(payload.taskId)) {
        transitioned = curr;
        break;
      }
      if (!currActive.includes(payload.taskId)) return;

      // A step with attempts left goes back to `pending` instead of failing, with the steps it
      // reruns (a verification reruns the build it judged); each carries the failure along.
      const attemptNo = step.attempt ?? 1;
      const retrying =
        !stalledByConvergence &&
        payload.status !== 'completed' &&
        step.retry !== undefined &&
        attemptNo < step.retry.maxAttempts;
      const failure: PlanStepFailure | undefined = retrying
        ? {
            stepId: step.id,
            taskId: payload.taskId,
            attempt: attemptNo,
            status: payload.status,
            ...(task?.haltCode !== undefined ? { haltCode: task.haltCode } : {}),
            ...(safeHaltReason !== undefined ? { haltReason: safeHaltReason } : {}),
            ...(failureDetail !== undefined ? { detail: failureDetail } : {}),
          }
        : undefined;
      const toReset =
        failure !== undefined ? causalRerunSet(curr.steps, step.id, step.retry?.rerun ?? []) : new Set<string>();
      const nextSteps = curr.steps.map((s, i): PlanStep => {
        if (failure !== undefined && toReset.has(s.id)) {
          return { ...resetStepToPending(s), lastFailure: failure };
        }
        return i === stepIdx
          ? {
              ...s,
              status: (payload.status === 'completed' ? 'completed' : 'failed') as 'completed' | 'failed',
              ...(payload.status === 'completed' ? { completedAt: now, frozen: true } : {}),
            }
          : s;
      });
      const remainingActive = currActive.filter((id) => id !== payload.taskId);
      const anyFailed = nextSteps.some((s) => s.status === 'failed');
      const allCompleted = nextSteps.every((s) => s.status === 'completed' || s.status === 'skipped');

      let nextStatus: PlanStatus = curr.status;
      let haltCode = curr.haltCode;
      // With continueOnStepFailure, steps that do not depend on the failed one may still be ready:
      // the plan pauses only once nothing runs and nothing else can start.
      const moreCanRun = curr.continueOnStepFailure === true && readyStepIndices(nextSteps).length > 0;
      if (anyFailed && remainingActive.length === 0 && !moreCanRun) {
        nextStatus = 'paused';
        haltCode = stalledByConvergence ? PLAN_STEP_STALLED : PLAN_STEP_FAILED;
      } else if (allCompleted && remainingActive.length === 0) {
        nextStatus = 'completed';
      }

      const nextPlan = withActiveIds(
        {
          ...curr,
          status: nextStatus,
          steps: nextSteps,
          lastTaskId: payload.taskId,
          ...(haltCode !== undefined ? { haltCode } : {}),
          updatedAt: now,
        },
        remainingActive
      );

      const transitionEvents = planTransitionEvents(rt, ctx, curr, nextPlan);
      try {
        await store.commit({
          writes: [
            {
              kind: 'put',
              collection: PLANS_COLLECTION,
              id: curr.id,
              data: nextPlan as unknown as Record<string, unknown>,
              expectedVersion: doc.version,
            },
          ],
          ...(transitionEvents.length > 0 ? { events: transitionEvents } : {}),
        });
        transitioned = nextPlan;
        break;
      } catch (err) {
        if (!isCasConflict(err) || attempt + 1 >= MAX_CAS_RETRIES) throw err;
      }
    } else {
      if (currActive.length === 0 && curr.lastTaskId === payload.taskId) {
        transitioned = curr;
        break;
      }
      if (!currActive.includes(payload.taskId)) return;
      const nextOutcome =
        payload.status === 'completed'
          ? isNoActionOutput(task?.structuredOutput)
            ? ('no_action' as const)
            : ('action_taken' as const)
          : curr.lastCheckOutcome;
      const nextPlan = withActiveIds(
        {
          ...curr,
          lastTaskId: payload.taskId,
          checksCompleted: payload.status === 'completed' ? curr.checksCompleted + 1 : curr.checksCompleted,
          ...(nextOutcome !== undefined ? { lastCheckOutcome: nextOutcome } : {}),
          lastCheckAt: now,
          updatedAt: now,
        },
        currActive.filter((id) => id !== payload.taskId)
      );
      const transitionEvents = planTransitionEvents(rt, ctx, curr, nextPlan);
      try {
        await store.commit({
          writes: [
            {
              kind: 'put',
              collection: PLANS_COLLECTION,
              id: curr.id,
              data: nextPlan as unknown as Record<string, unknown>,
              expectedVersion: doc.version,
            },
          ],
          ...(transitionEvents.length > 0 ? { events: transitionEvents } : {}),
        });
        transitioned = nextPlan;
        break;
      } catch (err) {
        if (!isCasConflict(err) || attempt + 1 >= MAX_CAS_RETRIES) throw err;
      }
    }
  }

  if (!transitioned || transitioned.status !== 'active' || transitioned.stale) return;
  const goal = await goals.getGoal(ctx, transitioned.goalId);
  if (!goal || goal.status !== 'active') return;

  if (transitioned.goalKind === 'finite') {
    // A failed step stops new dispatch (unless the plan continues on step failure, when only its
    // dependents stay blocked); wait for any remaining running branches to drain.
    if (!transitioned.continueOnStepFailure && transitioned.steps.some((s) => s.status === 'failed')) return;
    if (transitioned.subtasksCreated >= maxSubtasksPerGoal) {
      if (activeIdsOf(transitioned).length === 0) {
        await mutatePlan(rt, ctx, transitioned.id, (curr) =>
          curr.status === 'active' && activeIdsOf(curr).length === 0
            ? {
                ...curr,
                status: 'paused',
                haltCode: PLAN_BUDGET_LIMIT_EXCEEDED,
                nextTimerId: undefined,
                updatedAt: ctx.nowIso(),
              }
            : undefined
        );
      }
      return;
    }
    if (!(await hasBudgetCapacity(rt, ctx, goal.id))) return;
    await spawnCheckOrStepTask(rt, ctx, transitioned, goal);
    return;
  }

  if (transitioned.subtasksCreated >= maxSubtasksPerGoal) {
    await mutatePlan(rt, ctx, transitioned.id, (curr) =>
      curr.status === 'active' && activeIdsOf(curr).length === 0
        ? {
            ...curr,
            status: 'paused',
            haltCode: PLAN_BUDGET_LIMIT_EXCEEDED,
            nextTimerId: undefined,
            updatedAt: ctx.nowIso(),
          }
        : undefined
    );
    return;
  }
  if (!(await hasBudgetCapacity(rt, ctx, goal.id))) return;
  if (transitioned.nextTimerId !== undefined) return;
  const delayMs = transitioned.checkIntervalMs ?? defaultCheckIntervalMs;
  const timer = await scheduler.scheduleTimer(ctx, {
    id: `${payload.taskId}-next-check`,
    delayMs,
    purpose: `plan:${transitioned.id}:check:${transitioned.checksCompleted + 1}`,
  });
  await mutatePlan(rt, ctx, transitioned.id, (curr) =>
    curr.status === 'active' && !curr.stale && activeIdsOf(curr).length === 0 && curr.nextTimerId === undefined
      ? { ...curr, nextTimerId: timer.id, updatedAt: ctx.nowIso() }
      : undefined
  );
};
