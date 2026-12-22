import { CONVERGENCE_PORT, type ConvergencePort } from '@neusym/contract-convergence';
import {
  MAX_PLAN_REPLANS,
  PLAN_BUDGET_LIMIT_EXCEEDED,
  PLAN_REPLAN_CONTEXT_KIND,
  PLAN_STEP_FAILED,
  PLAN_STEP_STALLED,
  type PlannerPort,
  type PlanRecord,
  type PlanStatus,
  type PlanStep,
  type PlanStepFailure,
} from '@neusym/contract-planner';
import { REDACTOR_PORT, type RedactorPort } from '@neusym/contract-redactor';
import { isTerminalTaskStatus, type TaskChangedPayload } from '@neusym/contract-tasks';
import { normalizeFailureText, sha256Hex, type RuntimeContext } from '@neusym/sdk';
import { MAX_CAS_RETRIES, MAX_RETRY_REASON_CHARS, PLANNER_KIT, PLANS_COLLECTION } from '../constants.js';
import {
  activeWindowTimestamps,
  effectiveSubtaskWindowMs,
  isCasConflict,
  isSubtaskAllowanceExhausted,
} from '../helpers.js';
import { hasBudgetCapacity, mutatePlan, planTransitionEvents } from '../store.js';
import type { PlannerRuntime } from '../types.js';
import { loadRetryFailureDetail } from './context-refs.js';
import { withPlanChain } from './chain.js';
import { activeIdsOf, causalRerunSet, readyStepIndices, resetStepToPending, withActiveIds } from './dag.js';
import { pauseWhenBudgetBlocked, spawnCheckOrStepTask } from './dispatch.js';
import { isNoActionOutput, parseStepsFromToolArg } from './validation.js';

export const handleTaskCompletedOrEnded = async (
  rt: PlannerRuntime,
  plannerPort: PlannerPort,
  ctx: RuntimeContext,
  payload: TaskChangedPayload
): Promise<void> => {
  const { handles, goals, tasks, scheduler, maxSubtasksPerGoal, defaultCheckIntervalMs, allowModelProcedureInput, allowModelPriority } = rt;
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

  // Handle completion/failure of a bounded live replanning task (`activeReplanTaskId`).
  if (matched.goalKind === 'finite' && matched.activeReplanTaskId === payload.taskId) {
    const rawStructured = task?.structuredOutput as Record<string, unknown> | undefined;
    if (payload.status === 'completed' && rawStructured && Array.isArray(rawStructured.steps)) {
      try {
        let revisedSteps = parseStepsFromToolArg(rawStructured.steps, allowModelProcedureInput, allowModelPriority) ?? [];
        const inputsById = !allowModelProcedureInput
          ? new Map(
              matched.steps
                .filter((st) => st.procedureInput !== undefined)
                .map((st) => [st.id, st.procedureInput!] as const)
            )
          : undefined;
        const mandatoryIds = new Set(matched.steps.filter((st) => st.mandatory === true).map((st) => st.id));
        revisedSteps = revisedSteps.map((st) => {
          const id = typeof st?.id === 'string' ? st.id.trim() : undefined;
          const carriedInput = id !== undefined ? inputsById?.get(id) : undefined;
          const carriedMandatory = id !== undefined && mandatoryIds.has(id);
          return {
            ...st,
            ...(carriedInput !== undefined ? { procedureInput: carriedInput } : {}),
            ...(carriedMandatory ? { mandatory: true } : {}),
          };
        });
        await plannerPort.revisePlan(ctx, matched.id, {
          steps: revisedSteps,
          preserveFrozen: true,
        });
        return;
      } catch {
        // Fall through to pause cleanly if proposed revision violates mandatory steps or split_rules
      }
    }
    for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
      const doc = await store.get<PlanRecord>(PLANS_COLLECTION, matched.id);
      if (!doc || doc.data.activeReplanTaskId !== payload.taskId) return;
      const curr = doc.data;
      const remaining = activeIdsOf(curr).filter((id) => id !== payload.taskId);
      const { activeReplanTaskId: _cleared, ...rest } = curr;
      const pausedPlan = withActiveIds(
        {
          ...rest,
          status: 'paused',
          haltCode: PLAN_STEP_FAILED,
          lastTaskId: payload.taskId,
          updatedAt: now,
        },
        remaining
      );
      const evs = planTransitionEvents(rt, ctx, curr, pausedPlan);
      try {
        await store.commit({
          writes: [
            {
              kind: 'put',
              collection: PLANS_COLLECTION,
              id: curr.id,
              data: pausedPlan as unknown as Record<string, unknown>,
              expectedVersion: doc.version,
            },
          ],
          ...(evs.length > 0 ? { events: evs } : {}),
        });
        return;
      } catch (err) {
        if (!isCasConflict(err) || attempt + 1 >= MAX_CAS_RETRIES) throw err;
      }
    }
    return;
  }
  const secrets = handles.getPort<RedactorPort>(REDACTOR_PORT);
  const safeHaltReason =
    task?.haltReason !== undefined
      ? (secrets ? secrets.redactText(ctx, task.haltReason) : task.haltReason).slice(0, MAX_RETRY_REASON_CHARS)
      : undefined;
  // A failure the environment caused (`noRetryCodes`): retrying or replanning would only repeat it.
  const noRetryCode =
    payload.status !== 'completed' && task?.haltCode !== undefined && rt.noRetryCodes.has(task.haltCode) ? task.haltCode : undefined;
  const failedStepForRetry =
    noRetryCode === undefined && matched.goalKind === 'finite' && payload.status !== 'completed'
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
          // Incidental detail (timings, timestamps, temp paths, random ids) must not make the same
          // failure look new each time, or a stall is never seen.
          ...(failureDetail !== undefined ? [sha256Hex(normalizeFailureText(failureDetail)).slice(0, 16)] : []),
        ],
        ...(task?.haltCode !== undefined ? { haltCode: task.haltCode } : {}),
      });
      if (conv.status === 'stalled') {
        stalledByConvergence = true;
      }
    }
  }

  let transitioned: PlanRecord | undefined;
  let completedNow = false;
  let claimedReplanSpec:
    | {
        readonly replanTaskId: string;
        readonly failedStep: PlanStep;
      }
    | undefined;
  for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
    claimedReplanSpec = undefined;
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
        noRetryCode === undefined &&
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
              ...(noRetryCode !== undefined ? { failureCode: noRetryCode } : {}),
            }
          : s;
      });
      let remainingActive = currActive.filter((id) => id !== payload.taskId);
      const anyFailed = nextSteps.some((s) => s.status === 'failed');
      const allCompleted = nextSteps.every((s) => s.status === 'completed' || s.status === 'skipped');

      let nextStatus: PlanStatus = curr.status;
      let haltCode = curr.haltCode;
      let nextReplanCount = curr.replanCount;
      let nextSubtasksCreated = curr.subtasksCreated;
      let nextActiveReplanTaskId = curr.activeReplanTaskId;

      const moreCanRun = curr.continueOnStepFailure === true && readyStepIndices(nextSteps).length > 0;
      const exhaustedAction = step.onExhausted ?? step.retry?.onExhausted ?? 'pause';
      const usedReplans = curr.replanCount ?? 0;
      const maxReplans = curr.maxReplans ?? MAX_PLAN_REPLANS;

      if (anyFailed && remainingActive.length === 0 && !moreCanRun) {
        if (
          payload.status !== 'completed' &&
          noRetryCode === undefined &&
          exhaustedAction === 'replan' &&
          usedReplans < maxReplans &&
          curr.subtasksCreated < maxSubtasksPerGoal
        ) {
          const replanTaskId = `${curr.id}-replan-${usedReplans + 1}`;
          nextReplanCount = usedReplans + 1;
          nextSubtasksCreated = curr.subtasksCreated + 1;
          nextActiveReplanTaskId = replanTaskId;
          remainingActive = [replanTaskId];
          claimedReplanSpec = { replanTaskId, failedStep: nextSteps[stepIdx]! };
        } else {
          nextStatus = 'paused';
          haltCode = stalledByConvergence ? PLAN_STEP_STALLED : PLAN_STEP_FAILED;
        }
      } else if (allCompleted && remainingActive.length === 0) {
        nextStatus = 'completed';
      }

      const nextPlan = withActiveIds(
        {
          ...curr,
          status: nextStatus,
          steps: nextSteps,
          subtasksCreated: nextSubtasksCreated,
          lastTaskId: payload.taskId,
          ...(nextReplanCount !== undefined ? { replanCount: nextReplanCount } : {}),
          ...(nextActiveReplanTaskId !== undefined ? { activeReplanTaskId: nextActiveReplanTaskId } : {}),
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
        completedNow = nextStatus === 'completed' && curr.status !== 'completed';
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

  // The plan finished: its goal's convergence scope (where its failed attempts were recorded)
  // converged. Best effort: a missing ledger or a failed write never undoes the plan's completion.
  if (completedNow && transitioned !== undefined) {
    await handles.getPort<ConvergencePort>(CONVERGENCE_PORT)?.markConverged(ctx, transitioned.goalId).catch(() => undefined);
  }

  if (claimedReplanSpec !== undefined && transitioned !== undefined) {
    const frozenIds = transitioned.steps.filter((s) => s.status === 'completed' && s.frozen).map((s) => s.id);
    const mandatoryIds = transitioned.steps.filter((s) => s.mandatory).map((s) => s.id);
    const failureExcerpt = await loadRetryFailureDetail(rt, ctx, payload.taskId);
    try {
      // From the plan's place in its event chain, as its steps are (`chain.ts`).
      await withPlanChain(rt, ctx, transitioned, (ctx) => tasks.createTask(ctx, {
        id: claimedReplanSpec.replanTaskId,
        goalId: transitioned.goalId,
        prompt: `Replan goal "${transitioned.goalId}" (plan "${transitioned.id}") after step "${claimedReplanSpec.failedStep.id}" exhausted attempts. Preserve frozen steps [${frozenIds.join(', ')}] and mandatory steps [${mandatoryIds.join(', ')}].`,
        ...(transitioned.replanAgentDefId !== undefined ? { agentDefId: transitioned.replanAgentDefId } : {}),
        ...(transitioned.replanAgentDefName !== undefined ? { agentDefName: transitioned.replanAgentDefName } : {}),
        ...(transitioned.replanWorkerRole !== undefined ? { workerRole: transitioned.replanWorkerRole } : {}),
        ...(transitioned.priority !== undefined ? { priority: transitioned.priority } : {}),
        ...(transitioned.urgency !== undefined ? { urgency: transitioned.urgency } : {}),
        contextItems: [
          {
            id: `plan-replan:${transitioned.id}:${claimedReplanSpec.replanTaskId}`,
            source: PLANNER_KIT.id,
            tenantId: ctx.tenantId,
            kind: PLAN_REPLAN_CONTEXT_KIND,
            tainted: true,
            content: {
              planId: transitioned.id,
              goalId: transitioned.goalId,
              failedStepId: claimedReplanSpec.failedStep.id,
              failedTaskId: payload.taskId,
              frozenStepIds: frozenIds,
              mandatoryStepIds: mandatoryIds,
              ...(safeHaltReason !== undefined ? { haltReason: safeHaltReason } : {}),
              ...(failureExcerpt !== undefined ? { detail: failureExcerpt } : {}),
            },
          },
        ],
      }));
    } catch {
      await mutatePlan(rt, ctx, transitioned.id, (curr) => {
        if (curr.activeReplanTaskId !== claimedReplanSpec!.replanTaskId) return undefined;
        const { activeReplanTaskId: _cleared, ...rest } = curr;
        return withActiveIds(
          {
            ...rest,
            status: 'paused',
            haltCode: PLAN_STEP_FAILED,
            subtasksCreated: Math.max(0, curr.subtasksCreated - 1),
            updatedAt: ctx.nowIso(),
          },
          activeIdsOf(curr).filter((id) => id !== claimedReplanSpec!.replanTaskId)
        );
      });
    }
    return;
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
    if (!(await hasBudgetCapacity(rt, ctx, goal.id))) {
      await pauseWhenBudgetBlocked(rt, ctx, transitioned.id);
      return;
    }
    await spawnCheckOrStepTask(rt, ctx, transitioned, goal);
    return;
  }

  const nowMs = ctx.nowMs();
  const windowMs = effectiveSubtaskWindowMs(transitioned, rt.subtaskWindowMs);
  if (isSubtaskAllowanceExhausted(transitioned, nowMs, maxSubtasksPerGoal, rt.subtaskWindowMs)) {
    if (windowMs === undefined) {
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
    // Rolling window cap reached: schedule the next check right after the oldest slot expires.
    if (!(await hasBudgetCapacity(rt, ctx, goal.id))) {
      await pauseWhenBudgetBlocked(rt, ctx, transitioned.id);
      return;
    }
    if (transitioned.nextTimerId !== undefined) return;
    const activeTs = activeWindowTimestamps(transitioned, nowMs, windowMs);
    const oldestTs = activeTs.length > 0 ? Math.min(...activeTs) : nowMs;
    const baseDelayMs = transitioned.checkIntervalMs ?? defaultCheckIntervalMs;
    const waitForSlotMs = Math.max(1, oldestTs + windowMs - nowMs + 1);
    const delayMs = Math.max(baseDelayMs, waitForSlotMs);
    const timer = await scheduler.scheduleTimer(ctx, {
      delayMs,
      purpose: `plan:${transitioned.id}:check:${transitioned.checksCompleted + 1}`,
    });
    await mutatePlan(rt, ctx, transitioned.id, (curr) =>
      curr.status === 'active' &&
      !curr.stale &&
      activeIdsOf(curr).length === 0 &&
      curr.nextTimerId === undefined
        ? { ...curr, nextTimerId: timer.id, updatedAt: ctx.nowIso() }
        : undefined
    );
    return;
  }
  if (!(await hasBudgetCapacity(rt, ctx, goal.id))) {
    await pauseWhenBudgetBlocked(rt, ctx, transitioned.id);
    return;
  }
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
