import { BLACKBOARD_PORT, type BlackboardPort } from '@neusym/contract-blackboard';
import { CONSTRAINTS_PORT, mergeRequiredChecks, type ConstraintsPort } from '@neusym/contract-constraints';
import type { GoalRecord } from '@neusym/contract-goals';
import {
  CODE_PLAN_SPLIT_RULE_VIOLATION,
  CODE_STEP_REFERENCE_UNRESOLVED,
  PLAN_BUDGET_BLOCKED,
  PLAN_CONTRACT_CONTEXT_KIND,
  PLAN_STEP_FAILED,
  type PlanRecord,
  type PlanStep,
} from '@neusym/contract-planner';
import { isTaskCreateRefusal } from '@neusym/contract-tasks';
import type { ContextItem, RuntimeContext } from '@neusym/sdk';
import {
  activeWindowTimestamps,
  effectiveSubtaskWindowMs,
  isCasConflict,
  isSubtaskAllowanceExhausted,
} from '../helpers.js';
import { hasBudgetCapacity, mutatePlan } from '../store.js';
import type { ClaimedTaskSpec, PlannerRuntime } from '../types.js';
import {
  checkSplitRules,
  evaluateConditionalSkips,
  forEachItemContextItem,
  resolveStepContextItems,
  resolveStepOutputRefs,
  stepInputTaintItem,
  retryContextItem,
} from './context-refs.js';
import { activeIdsOf, readyStepIndices, resetStepToPending, withActiveIds } from './dag.js';
import { withPlanChain } from './chain.js';
import { expandReadyForEachSteps } from './fanout.js';

/**
 * The goal's budget or the kill switch blocks new work. With nothing of the plan running, nothing
 * would ever wake it, so pause it with `PLAN_BUDGET_BLOCKED` (publishing `plan.budget_exhausted`):
 * it resumes when the kill switch is turned off, or by `setPlanStatus` once the budget allows.
 */
export const pauseWhenBudgetBlocked = async (
  rt: PlannerRuntime,
  ctx: RuntimeContext,
  planId: string
): Promise<PlanRecord | undefined> =>
  mutatePlan(rt, ctx, planId, (curr) =>
    curr.status === 'active' && activeIdsOf(curr).length === 0
      ? { ...curr, status: 'paused', haltCode: PLAN_BUDGET_BLOCKED, nextTimerId: undefined, updatedAt: ctx.nowIso() }
      : undefined
  );

export const spawnCheckOrStepTask = async (
  rt: PlannerRuntime,
  ctx: RuntimeContext,
  plan: PlanRecord,
  goal: GoalRecord
): Promise<PlanRecord> => {
  const { handles, tasks, maxSubtasksPerGoal, maxParallelSteps } = rt;
  if (plan.status !== 'active' || plan.stale || goal.status !== 'active') {
    return plan;
  }
  if (plan.goalKind === 'finite') {
    plan = await evaluateConditionalSkips(rt, ctx, plan);
    if (plan.status !== 'active') return plan;
    plan = await expandReadyForEachSteps(rt, ctx, plan);
    if (plan.status !== 'active') return plan;
  }
  if (isSubtaskAllowanceExhausted(plan, ctx.nowMs(), maxSubtasksPerGoal, rt.subtaskWindowMs)) {
    return plan;
  }
  if (!(await hasBudgetCapacity(rt, ctx, goal.id))) {
    return (await pauseWhenBudgetBlocked(rt, ctx, plan.id)) ?? plan;
  }

  const now = ctx.nowIso();

  if (plan.goalKind === 'finite') {
    if (!plan.continueOnStepFailure && plan.steps.some((s) => s.status === 'failed')) {
      return plan;
    }

    let claimedSpecs: ClaimedTaskSpec[] = [];
    const claimed = await mutatePlan(rt, ctx, plan.id, (curr) => {
      claimedSpecs = [];
      if (curr.status !== 'active' || curr.stale) return undefined;
      if (!curr.continueOnStepFailure && curr.steps.some((s) => s.status === 'failed')) return undefined;
      const active = activeIdsOf(curr);
      const parallelSlots = maxParallelSteps - active.length;
      const budgetSlots = maxSubtasksPerGoal - curr.subtasksCreated;
      const slots = Math.min(parallelSlots, budgetSlots);
      if (slots <= 0) return undefined;

      const ready = readyStepIndices(curr.steps).slice(0, slots);
      if (ready.length === 0) return undefined;

      const readySet = new Set(ready);
      const addedIds: string[] = [];
      const nextSteps = curr.steps.map((s, i) => {
        if (!readySet.has(i)) return s;
        const nextAttempt = (s.attempt ?? 0) + 1;
        const taskId = `${curr.id}-s-${s.id}-a${nextAttempt}`;
        addedIds.push(taskId);
        claimedSpecs.push({
          taskId,
          stepId: s.id,
          prompt: s.prompt,
          ...(s.workerRole !== undefined ? { workerRole: s.workerRole } : {}),
          ...(s.agentDefId !== undefined ? { agentDefId: s.agentDefId } : {}),
          ...(s.agentDefName !== undefined ? { agentDefName: s.agentDefName } : {}),
          ...(s.procedureInput !== undefined ? { procedureInput: s.procedureInput } : {}),
          ...(s.contextFromSteps !== undefined ? { contextFromSteps: s.contextFromSteps } : {}),
          ...(s.blackboardContractsScope !== undefined
            ? { blackboardContractsScope: s.blackboardContractsScope }
            : {}),
          ...(s.acceptanceCriteria !== undefined ? { acceptanceCriteria: s.acceptanceCriteria } : {}),
          ...(s.lastFailure !== undefined ? { lastFailure: s.lastFailure } : {}),
          ...(s.forEachItem !== undefined ? { forEachItem: s.forEachItem } : {}),
          // A step's own priority over the plan's: the order a worker pool takes the work in.
          ...((s.priority ?? curr.priority) !== undefined ? { priority: (s.priority ?? curr.priority)! } : {}),
          ...((s.urgency ?? curr.urgency) !== undefined ? { urgency: (s.urgency ?? curr.urgency)! } : {}),
          ...(s.outputSchema !== undefined ? { outputSchema: s.outputSchema } : {}),
        });
        return {
          ...s,
          status: 'running' as const,
          taskId,
          attempt: nextAttempt,
        };
      });

      const nextActive = [...active, ...addedIds];
      return withActiveIds(
        {
          ...curr,
          steps: nextSteps,
          subtasksCreated: curr.subtasksCreated + addedIds.length,
          updatedAt: now,
        },
        nextActive
      );
    });

    if (!claimed || claimedSpecs.length === 0) return claimed ?? plan;

    // The step tasks are created from the plan's place in its event chain (`chain.ts`), so a long
    // plan never reaches the kernel's event depth limit one step at a time.
    return withPlanChain(rt, ctx, claimed, async (ctx) => {
      // Create each claimed task with its fixed step-keyed id; give back any uncreated claims on error.
      for (let i = 0; i < claimedSpecs.length; i++) {
        const spec = claimedSpecs[i]!;
        try {
          const resolvedInput =
            spec.procedureInput !== undefined
              ? await resolveStepOutputRefs(rt, ctx, claimed, spec.stepId, spec.procedureInput, spec.forEachItem)
              : undefined;
          const procedureInput = resolvedInput?.input;
          // A shard's lease can come from its element, which createPlan never saw: hold it to the
          // split rules now (a refusal fails this shard's step, like any create refusal).
          if (spec.forEachItem !== undefined && procedureInput !== undefined) {
            await checkSplitRules(rt, ctx, [
              { id: spec.stepId, title: spec.stepId, prompt: spec.prompt, status: 'pending', procedureInput, ...(spec.workerRole !== undefined ? { workerRole: spec.workerRole } : {}) },
            ]);
          }
          // What the plan was started with comes first (an admitted request's untrusted text, say).
          const stepContextItems: ContextItem[] = [...(claimed.contextItems ?? [])];
          if (resolvedInput !== undefined && resolvedInput.taintedFromSteps.length > 0) {
            stepContextItems.push(stepInputTaintItem(ctx, spec.stepId, resolvedInput.taintedFromSteps));
          }
          if (spec.contextFromSteps !== undefined && spec.contextFromSteps.length > 0) {
            stepContextItems.push(...(await resolveStepContextItems(rt, ctx, claimed, spec.stepId, spec.contextFromSteps)));
          }
          if (spec.blackboardContractsScope !== undefined) {
            const bb = handles.getPort<BlackboardPort>(BLACKBOARD_PORT);
            if (bb) {
              const frozenContracts = await bb.listContracts(ctx, {
                resourceScope: spec.blackboardContractsScope,
                frozenOnly: true,
              });
              for (const ctr of frozenContracts) {
                stepContextItems.push({
                  id: ctx.nextId('ctx'),
                  tenantId: ctx.tenantId,
                  kind: PLAN_CONTRACT_CONTEXT_KIND,
                  content: JSON.stringify({
                    resourceScope: ctr.resourceScope,
                    contractKey: ctr.contractKey,
                    boundPaths: ctr.boundPaths,
                    summary: ctr.summary,
                    schemaOrSignature: ctr.schemaOrSignature,
                    version: ctr.version,
                    sha256: ctr.sha256,
                  }),
                  source: `blackboard:contract:${ctr.contractKey}`,
                  // Published from tainted context, its text may be untrusted whoever its author.
                  tainted: ctr.authorKind !== 'system' || ctr.tainted === true,
                });
              }
            }
          }
          if (spec.forEachItem !== undefined) {
            stepContextItems.push(
              forEachItemContextItem(rt, ctx, spec.stepId, spec.forEachItem, spec.procedureInput?.[spec.forEachItem.itemVar])
            );
          }
          if (spec.lastFailure !== undefined) {
            stepContextItems.push(retryContextItem(ctx, spec.stepId, spec.lastFailure));
          }
          let mergedCriteria = spec.acceptanceCriteria ? [...spec.acceptanceCriteria] : undefined;
          const constraintsPort = handles.getPort<ConstraintsPort>(CONSTRAINTS_PORT);
          if (constraintsPort) {
            const leaseObj = procedureInput?.lease as { paths?: unknown } | undefined;
            const leasePaths = Array.isArray(leaseObj?.paths)
              ? (leaseObj.paths as unknown[]).filter((p): p is string => typeof p === 'string')
              : undefined;
            const matched = await constraintsPort.resolveMatchingConstraints(ctx, {
              ...(spec.workerRole !== undefined ? { workerRole: spec.workerRole } : {}),
              ...(leasePaths && leasePaths.length > 0 ? { paths: leasePaths } : {}),
            });
            const extras = matched
              .filter((c) => c.kind === 'required_check' && c.checkSpec !== undefined)
              .map((c) => c.checkSpec!);
            if (extras.length > 0) {
              mergedCriteria = mergeRequiredChecks(mergedCriteria, extras);
            }
          }
          await tasks.createTask(ctx, {
            id: spec.taskId,
            prompt: spec.prompt,
            goalId: goal.id,
            ...(spec.workerRole !== undefined ? { workerRole: spec.workerRole } : {}),
            ...(spec.agentDefId !== undefined ? { agentDefId: spec.agentDefId } : {}),
            ...(spec.agentDefName !== undefined ? { agentDefName: spec.agentDefName } : {}),
            ...(procedureInput !== undefined ? { procedureInput } : {}),
            ...(mergedCriteria !== undefined && mergedCriteria.length > 0 ? { acceptanceCriteria: mergedCriteria } : {}),
            ...(stepContextItems.length > 0 ? { contextItems: stepContextItems } : {}),
            ...(spec.priority !== undefined ? { priority: spec.priority } : {}),
            ...(spec.urgency !== undefined ? { urgency: spec.urgency } : {}),
            ...(spec.outputSchema !== undefined ? { outputSchema: spec.outputSchema } : {}),
          });
        } catch (err) {
          if (isCasConflict(err) && (await tasks.getTask(ctx, spec.taskId).catch(() => undefined)) !== undefined) {
            continue;
          }
          // A refusal is decided by the step itself (a role this workspace may not create, a
          // reference to an output that is not there, ...): retrying the delivery fails the same way
          // and would hold back every later planner event of the tenant. Record the step as failed
          // with the refusal code instead, and give back the other claims; the plan pauses once
          // nothing of it is running.
          const refused =
            isTaskCreateRefusal(err) ||
            (err as { code?: unknown }).code === CODE_STEP_REFERENCE_UNRESOLVED ||
            (err as { code?: unknown }).code === CODE_PLAN_SPLIT_RULE_VIOLATION
              ? spec.taskId
              : undefined;
          const uncreatedIds = new Set(claimedSpecs.slice(i).map((s) => s.taskId));
          const givenBack = await mutatePlan(rt, ctx, plan.id, (curr) => {
            const curActive = activeIdsOf(curr);
            const removedCount = curActive.filter((id) => uncreatedIds.has(id)).length;
            if (removedCount === 0) return undefined;
            const remainingActive = curActive.filter((id) => !uncreatedIds.has(id));
            const nextSteps = curr.steps.map((s): PlanStep => {
              if (s.taskId === undefined || !uncreatedIds.has(s.taskId)) return s;
              const pending = resetStepToPending(s, true);
              return s.taskId === refused ? { ...pending, status: 'failed', failureCode: (err as { code: string }).code } : pending;
            });
            const pause = refused !== undefined && remainingActive.length === 0;
            return withActiveIds(
              {
                ...curr,
                steps: nextSteps,
                subtasksCreated: Math.max(0, curr.subtasksCreated - removedCount),
                ...(pause ? { status: 'paused' as const, haltCode: PLAN_STEP_FAILED } : {}),
                updatedAt: ctx.nowIso(),
              },
              remainingActive
            );
          }).catch((mutateErr: unknown) => {
            if (refused !== undefined) throw mutateErr;
            return undefined;
          });
          if (refused !== undefined) return givenBack ?? claimed;
          throw err;
        }
      }
      return claimed;
    });
  }

  // Continuous monitoring goal: spawn periodic check task (at most 1 active at a time).
  let taskId = '';
  let prompt = '';
  let previousTimerId: string | undefined;
  const nowMs = ctx.nowMs();
  let appendedTs: number | undefined;
  const claimed = await mutatePlan(rt, ctx, plan.id, (curr) => {
    if (
      curr.status !== 'active' ||
      curr.stale ||
      activeIdsOf(curr).length > 0 ||
      isSubtaskAllowanceExhausted(curr, nowMs, maxSubtasksPerGoal, rt.subtaskWindowMs)
    ) {
      return undefined;
    }
    const windowMs = effectiveSubtaskWindowMs(curr, rt.subtaskWindowMs);
    const nextWindowTs =
      windowMs !== undefined ? [...activeWindowTimestamps(curr, nowMs, windowMs), nowMs] : undefined;
    appendedTs = windowMs !== undefined ? nowMs : undefined;
    taskId = `${curr.id}-task-${curr.subtasksCreated + 1}`;
    prompt = curr.checkPrompt ?? goal.title;
    previousTimerId = curr.nextTimerId;
    return withActiveIds(
      {
        ...curr,
        nextTimerId: undefined,
        subtasksCreated: curr.subtasksCreated + 1,
        ...(nextWindowTs !== undefined ? { subtaskWindowTimestampsMs: nextWindowTs } : {}),
        updatedAt: now,
      },
      [taskId]
    );
  });
  if (!claimed || claimed.activeTaskId !== taskId || taskId === '') return claimed ?? plan;

  try {
    await tasks.createTask(ctx, {
      id: taskId,
      prompt,
      goalId: goal.id,
      ...(claimed.priority !== undefined ? { priority: claimed.priority } : {}),
      ...(claimed.urgency !== undefined ? { urgency: claimed.urgency } : {}),
    });
  } catch (err) {
    if (isCasConflict(err) && (await tasks.getTask(ctx, taskId).catch(() => undefined)) !== undefined) {
      return claimed;
    }
    await mutatePlan(rt, ctx, plan.id, (curr) => {
      if (!activeIdsOf(curr).includes(taskId)) return undefined;
      let rolledWindowTs = curr.subtaskWindowTimestampsMs;
      if (appendedTs !== undefined && rolledWindowTs !== undefined) {
        const idx = rolledWindowTs.lastIndexOf(appendedTs);
        if (idx >= 0) {
          rolledWindowTs = [...rolledWindowTs.slice(0, idx), ...rolledWindowTs.slice(idx + 1)];
        }
      }
      return withActiveIds(
        {
          ...curr,
          ...(previousTimerId !== undefined ? { nextTimerId: previousTimerId } : {}),
          subtasksCreated: Math.max(0, curr.subtasksCreated - 1),
          ...(rolledWindowTs !== undefined ? { subtaskWindowTimestampsMs: rolledWindowTs } : {}),
          updatedAt: ctx.nowIso(),
        },
        activeIdsOf(curr).filter((id) => id !== taskId)
      );
    }).catch(() => undefined);
    throw err;
  }
  return claimed;
};
