import {
  CODE_PLAN_MANDATORY_STEP_DROPPED,
  HALT_PLAN_CANCELLED,
  MAX_PLAN_CONTEXT_BYTES,
  MAX_PLAN_CONTEXT_ITEMS,
  MAX_PLAN_REPLANS,
  PLAN_BUDGET_LIMIT_EXCEEDED,
  PLAN_CLOSED,
  type CreatePlanInput,
  type PlannerPort,
  type PlanRecord,
  type PlanStatus,
  type PlanStep,
  type RevisePlanInput,
} from '@neusym/contract-planner';
import { AGENT_DEF_NAME_RE } from '@neusym/contract-tasks';
import { toolRefusal } from '@neusym/contract-tools';
import type { RuntimeContext } from '@neusym/sdk';
import { PLAN_GOAL_CLAIMS_COLLECTION, PLANS_COLLECTION, VALID_PLAN_STATUSES } from './constants.js';
import { codedError, isCasConflict, isSubtaskAllowanceExhausted } from './helpers.js';
import { anchorPlanChain } from './planning/chain.js';
import { checkStepsCreatable } from './planning/context-refs.js';
import { activeIdsOf, resetStepToPending, usedStepAttempts, withActiveIds } from './planning/dag.js';
import { spawnCheckOrStepTask } from './planning/dispatch.js';
import { normalizeSteps, validatePriority } from './planning/validation.js';
import {
  assertNotTrialContext,
  cancelPendingTimer,
  haltTaskBestEffort,
  mutatePlan,
  pickActiveOrLatestPlanForGoal,
} from './store.js';
import type { PlannerRuntime } from './types.js';

export function createPlannerPort(rt: PlannerRuntime): PlannerPort {
  const { handles, goals, scheduler, maxSubtasksPerGoal, defaultCheckIntervalMs } = rt;
  const plannerPort: PlannerPort = {
    async createPlan(ctx: RuntimeContext, input: CreatePlanInput): Promise<PlanRecord> {
      await assertNotTrialContext(rt, ctx);
      const goalId = typeof input.goalId === 'string' ? input.goalId.trim() : '';
      if (goalId.length === 0) {
        throw toolRefusal('INVALID_PLAN', 'Plan requires a non-empty goalId.');
      }
      const goal = await goals.getGoal(ctx, goalId);
      if (!goal) {
        throw toolRefusal('GOAL_NOT_FOUND', `Goal "${goalId}" not found.`);
      }
      if (goal.status === 'cancelled') {
        throw toolRefusal('GOAL_CANCELLED', `Goal "${goalId}" is cancelled.`);
      }

      // The goal's claim is read before its plans: a createPlan that commits after this read moves
      // the claim, so this call's commit (against the version read here) is refused.
      const claim = await handles.storeFor(ctx).get<{ goalId: string; planId: string }>(
        PLAN_GOAL_CLAIMS_COLLECTION,
        goal.id
      );
      const existingDocs = await handles.storeFor(ctx).query<PlanRecord>(PLANS_COLLECTION, {
        index: 'by_goal',
        values: [goal.id],
      });
      if (existingDocs.some((d) => d.data.status === 'active' || d.data.status === 'paused')) {
        throw toolRefusal('PLAN_ALREADY_EXISTS', `Goal "${goal.id}" already has an open plan.`);
      }

      const steps = normalizeSteps(input.steps);
      if (goal.kind === 'finite' && steps.length === 0) {
        throw toolRefusal('INVALID_PLAN', 'A finite goal plan must declare at least one step.');
      }
      await checkStepsCreatable(rt, ctx, goal.id, steps);

      const interval =
        input.checkIntervalMs !== undefined
          ? input.checkIntervalMs
          : goal.kind === 'continuous'
            ? defaultCheckIntervalMs
            : undefined;
      if (interval !== undefined && (!Number.isInteger(interval) || interval < 1_000)) {
        throw toolRefusal('INVALID_PLAN', 'checkIntervalMs must be an integer >= 1000.');
      }
      const subtaskWindowMs = input.subtaskWindowMs;
      if (subtaskWindowMs !== undefined && (!Number.isInteger(subtaskWindowMs) || subtaskWindowMs < 1_000)) {
        throw toolRefusal('INVALID_PLAN', 'subtaskWindowMs must be an integer >= 1000.');
      }
      if (
        input.maxReplans !== undefined &&
        (!Number.isInteger(input.maxReplans) || input.maxReplans < 0 || input.maxReplans > MAX_PLAN_REPLANS)
      ) {
        throw toolRefusal('INVALID_PLAN', `maxReplans must be an integer from 0 to ${MAX_PLAN_REPLANS}.`);
      }

      if (input.replanAgentDefName !== undefined) {
        if (typeof input.replanAgentDefName !== 'string' || !AGENT_DEF_NAME_RE.test(input.replanAgentDefName.trim())) {
          throw toolRefusal('INVALID_PLAN', `replanAgentDefName must be an agent definition's name matching ${AGENT_DEF_NAME_RE.source}.`);
        }
        if (input.replanAgentDefId !== undefined) {
          throw toolRefusal('INVALID_PLAN', 'A plan names its replan agent by replanAgentDefId or by replanAgentDefName, not both.');
        }
      }

      if (input.contextItems !== undefined) {
        if (
          !Array.isArray(input.contextItems) ||
          input.contextItems.length > MAX_PLAN_CONTEXT_ITEMS ||
          input.contextItems.some((c) => c === null || typeof c !== 'object' || typeof c.id !== 'string' || typeof c.kind !== 'string') ||
          Buffer.byteLength(JSON.stringify(input.contextItems), 'utf8') > MAX_PLAN_CONTEXT_BYTES
        ) {
          throw toolRefusal(
            'INVALID_PLAN',
            `contextItems must be at most ${MAX_PLAN_CONTEXT_ITEMS} context items with a string id and kind, at most ${MAX_PLAN_CONTEXT_BYTES} bytes as JSON.`
          );
        }
      }

      const planPriority = validatePriority('The plan', input);
      // A finite plan keeps its place in its event chain: its steps are dispatched from there, not
      // one hop below the step before (a continuous plan's checks come from its timers, which keep
      // theirs). Taken before the commit: a refused commit leaves an unused anchor, nothing else.
      const chainAnchorId = goal.kind === 'finite' ? await anchorPlanChain(rt, ctx) : undefined;
      const now = ctx.nowIso();
      const plan: PlanRecord = {
        id: ctx.nextId('plan'),
        tenantId: ctx.tenantId,
        goalId: goal.id,
        goalKind: goal.kind,
        goalRevision: goal.revision,
        stale: false,
        status: 'active',
        steps,
        ...(chainAnchorId !== undefined ? { chainAnchorId } : {}),
        ...(input.continueOnStepFailure === true && goal.kind === 'finite' ? { continueOnStepFailure: true } : {}),
        ...planPriority,
        ...(input.maxReplans !== undefined ? { maxReplans: input.maxReplans } : {}),
        ...(input.replanAgentDefId !== undefined ? { replanAgentDefId: input.replanAgentDefId.trim() } : {}),
        ...(input.replanAgentDefName !== undefined ? { replanAgentDefName: input.replanAgentDefName.trim() } : {}),
        ...(input.replanWorkerRole !== undefined ? { replanWorkerRole: input.replanWorkerRole.trim() } : {}),
        ...(input.contextItems !== undefined && input.contextItems.length > 0 ? { contextItems: [...input.contextItems] } : {}),
        ...(interval !== undefined ? { checkIntervalMs: interval } : {}),
        ...(goal.kind === 'continuous' && subtaskWindowMs !== undefined ? { subtaskWindowMs } : {}),
        ...(goal.kind === 'continuous' ? { checkPrompt: input.checkPrompt?.trim() || goal.title } : {}),
        checksCompleted: 0,
        subtasksCreated: 0,
        createdAt: now,
        updatedAt: now,
      };

      try {
        await handles.storeFor(ctx).commit({
          writes: [
            {
              kind: 'put',
              collection: PLANS_COLLECTION,
              id: plan.id,
              data: plan as unknown as Record<string, unknown>,
              expectedVersion: 0,
            },
            {
              kind: 'put',
              collection: PLAN_GOAL_CLAIMS_COLLECTION,
              id: goal.id,
              data: { goalId: goal.id, planId: plan.id },
              expectedVersion: claim?.version ?? 0,
            },
          ],
        });
      } catch (err) {
        if (isCasConflict(err)) {
          throw codedError('PLAN_ALREADY_EXISTS', `Goal "${goal.id}" already has an open plan.`);
        }
        throw err;
      }

      const startImmediately = input.startImmediately !== false;
      if (startImmediately && goal.status === 'active') {
        return spawnCheckOrStepTask(rt, ctx, plan, goal);
      }
      if (!startImmediately && goal.kind === 'continuous' && goal.status === 'active') {
        const timer = await scheduler.scheduleTimer(ctx, {
          delayMs: plan.checkIntervalMs ?? defaultCheckIntervalMs,
          purpose: `plan:${plan.id}:check:1`,
        });
        return (
          (await mutatePlan(rt, ctx, plan.id, (curr) => ({
            ...curr,
            nextTimerId: timer.id,
            updatedAt: ctx.nowIso(),
          }))) ?? plan
        );
      }
      return plan;
    },

    async getPlan(ctx, planId) {
      const doc = await handles.storeFor(ctx).get<PlanRecord>(PLANS_COLLECTION, planId);
      return doc?.data;
    },

    async getPlanForGoal(ctx, goalId) {
      const docs = await handles.storeFor(ctx).query<PlanRecord>(PLANS_COLLECTION, {
        index: 'by_goal',
        values: [goalId],
      });
      return pickActiveOrLatestPlanForGoal(docs.map((d) => d.data));
    },

    async listPlans(ctx, filter) {
      const store = handles.storeFor(ctx);
      if (filter?.status !== undefined) {
        const docs = await store.query<PlanRecord>(PLANS_COLLECTION, {
          index: 'by_status',
          values: [filter.status],
        });
        return docs.map((d) => d.data);
      }
      const results: PlanRecord[] = [];
      for (const st of VALID_PLAN_STATUSES) {
        const docs = await store.query<PlanRecord>(PLANS_COLLECTION, { index: 'by_status', values: [st] });
        for (const d of docs) results.push(d.data);
      }
      return results;
    },

    async revisePlan(ctx: RuntimeContext, planId: string, patch: RevisePlanInput): Promise<PlanRecord> {
      await assertNotTrialContext(rt, ctx);
      const existing = await plannerPort.getPlan(ctx, planId);
      if (!existing) {
        throw toolRefusal('PLAN_NOT_FOUND', `Plan "${planId}" not found.`);
      }
      const goal = await goals.getGoal(ctx, existing.goalId);
      if (!goal) {
        throw codedError('GOAL_NOT_FOUND', `Goal "${existing.goalId}" not found.`);
      }
      if (
        patch.checkIntervalMs !== undefined &&
        (!Number.isInteger(patch.checkIntervalMs) || patch.checkIntervalMs < 1_000)
      ) {
        throw toolRefusal('INVALID_PLAN', 'checkIntervalMs must be an integer >= 1000.');
      }

      const preserveFrozen = patch.preserveFrozen !== false;
      const nextSteps = patch.steps !== undefined ? normalizeSteps(patch.steps) : undefined;
      if (nextSteps !== undefined) await checkStepsCreatable(rt, ctx, goal.id, nextSteps);
      await cancelPendingTimer(rt, ctx, existing.nextTimerId);

      // Replace the steps first, then halt the step tasks the old list was running: once the plan no
      // longer names them, their `halted` events cannot touch the new steps. A step id used before
      // continues its attempt numbering, so its next task never reuses an earlier task's id.
      const now = ctx.nowIso();
      let toHalt: string[] = [];
      const revised = (await mutatePlan(rt, ctx, planId, (curr) => {
        toHalt = [];
        const base: PlanRecord = {
          ...curr,
          goalRevision: goal.revision,
          stale: false,
          nextTimerId: undefined,
          ...(patch.checkIntervalMs !== undefined ? { checkIntervalMs: patch.checkIntervalMs } : {}),
          ...(patch.checkPrompt !== undefined ? { checkPrompt: patch.checkPrompt.trim() } : {}),
          updatedAt: now,
        };
        if (nextSteps === undefined) return base;
        if (preserveFrozen) {
          const nextIds = new Set(nextSteps.map((s) => s.id));
          for (const old of curr.steps) {
            if (old.mandatory === true && !nextIds.has(old.id)) {
              throw codedError(
                CODE_PLAN_MANDATORY_STEP_DROPPED,
                `Plan "${planId}" cannot drop mandatory step "${old.id}".`
              );
            }
          }
        }
        const frozenById = preserveFrozen
          ? new Map(
              curr.steps
                .filter((s) => s.status === 'completed' && s.frozen === true)
                .map((s) => [s.id, s] as const)
            )
          : new Map<string, PlanStep>();
        const halt = new Set<string>(activeIdsOf(curr));
        for (const s of curr.steps) {
          if (s.status === 'running' && s.taskId !== undefined) halt.add(s.taskId);
        }
        // Do not self-halt a live replanning task invoking revisePlan mid-run!
        if (ctx.taskId !== undefined && curr.activeReplanTaskId === ctx.taskId) {
          halt.delete(ctx.taskId);
        }
        toHalt = [...halt];
        const used = usedStepAttempts(curr);
        const mergedSteps = nextSteps.map((s) => {
          const frozenStep = frozenById.get(s.id);
          if (frozenStep) return frozenStep;
          return used[s.id] !== undefined ? { ...s, attempt: used[s.id] } : s;
        });
        const { activeReplanTaskId: _clearedReplan, ...baseWithoutReplan } = base;
        return withActiveIds(
          {
            ...baseWithoutReplan,
            steps: mergedSteps,
            ...(Object.keys(used).length > 0 ? { stepAttempts: used } : {}),
          },
          []
        );
      }))!;
      for (const taskId of toHalt) {
        await haltTaskBestEffort(rt, ctx, taskId, `Plan "${planId}" steps were revised.`);
      }

      if (revised.goalKind === 'finite') {
        return revised.status === 'active' && goal.status === 'active'
          ? spawnCheckOrStepTask(rt, ctx, revised, goal)
          : revised;
      }
      if (
        revised.goalKind === 'continuous' &&
        revised.status === 'active' &&
        goal.status === 'active' &&
        activeIdsOf(revised).length === 0 &&
        revised.subtasksCreated < maxSubtasksPerGoal
      ) {
        const timer = await scheduler.scheduleTimer(ctx, {
          delayMs: revised.checkIntervalMs ?? defaultCheckIntervalMs,
          purpose: `plan:${revised.id}:check:${revised.checksCompleted + 1}`,
        });
        return (
          (await mutatePlan(rt, ctx, revised.id, (curr) =>
            curr.status === 'active' && !curr.stale && activeIdsOf(curr).length === 0
              ? { ...curr, nextTimerId: timer.id, updatedAt: ctx.nowIso() }
              : undefined
          )) ?? revised
        );
      }
      return revised;
    },

    async setPlanStatus(ctx: RuntimeContext, planId: string, status: PlanStatus): Promise<PlanRecord> {
      await assertNotTrialContext(rt, ctx);
      if (!VALID_PLAN_STATUSES.includes(status)) {
        throw codedError('INVALID_PLAN', `Invalid plan status "${String(status)}".`);
      }
      const existing = await plannerPort.getPlan(ctx, planId);
      if (!existing) {
        throw toolRefusal('PLAN_NOT_FOUND', `Plan "${planId}" not found.`);
      }
      if (existing.status === 'completed' || existing.status === 'cancelled') {
        if (existing.status === status) return existing;
        throw codedError(PLAN_CLOSED, `Plan "${planId}" is ${existing.status} and cannot be moved to "${status}".`);
      }
      if (status === 'paused' || status === 'cancelled' || status === 'completed') {
        await cancelPendingTimer(rt, ctx, existing.nextTimerId);
        let toHalt: string[] = [];
        const updated = (await mutatePlan(rt, ctx, planId, (curr) => {
          if (status === 'cancelled') {
            const halt = new Set<string>(activeIdsOf(curr));
            for (const s of curr.steps) {
              if (s.status === 'running' && s.taskId !== undefined) halt.add(s.taskId);
            }
            toHalt = [...halt];
            return withActiveIds(
              {
                ...curr,
                status,
                nextTimerId: undefined,
                updatedAt: ctx.nowIso(),
              },
              []
            );
          }
          return {
            ...curr,
            status,
            nextTimerId: undefined,
            updatedAt: ctx.nowIso(),
          };
        }))!;
        for (const taskId of toHalt) {
          await haltTaskBestEffort(rt, ctx, taskId, `Plan "${planId}" was cancelled.`, HALT_PLAN_CANCELLED);
        }
        return updated;
      }
      if (existing.status === 'active') return existing;

      if (isSubtaskAllowanceExhausted(existing, ctx.nowMs(), maxSubtasksPerGoal, rt.subtaskWindowMs)) {
        throw codedError(
          PLAN_BUDGET_LIMIT_EXCEEDED,
          `Plan "${planId}" used its ${maxSubtasksPerGoal} subtasks; it cannot resume.`
        );
      }
      const { haltCode: _cleared, ...rest } = existing;
      const resumed =
        (await mutatePlan(rt, ctx, planId, (curr) => {
          if (curr.status !== 'paused') return undefined;
          const { haltCode: _old, ...open } = curr;
          return {
            ...open,
            status: 'active' as const,
            // A finite plan resets failed steps to pending while preserving dependsOn, workerRole, agentDefId, attempt.
            steps: curr.steps.map((s) => (s.status === 'failed' ? resetStepToPending(s, false) : s)),
            updatedAt: ctx.nowIso(),
          };
        })) ?? { ...rest, status: 'active' as const };

      const goal = await goals.getGoal(ctx, resumed.goalId);
      if (!goal || goal.status !== 'active' || resumed.stale) return resumed;
      if (resumed.goalKind === 'finite') return spawnCheckOrStepTask(rt, ctx, resumed, goal);
      if (activeIdsOf(resumed).length > 0 || resumed.nextTimerId !== undefined) return resumed;
      const timer = await scheduler.scheduleTimer(ctx, {
        delayMs: resumed.checkIntervalMs ?? defaultCheckIntervalMs,
        purpose: `plan:${resumed.id}:check:${resumed.checksCompleted + 1}`,
      });
      return (
        (await mutatePlan(rt, ctx, resumed.id, (curr) =>
          curr.status === 'active' &&
          !curr.stale &&
          activeIdsOf(curr).length === 0 &&
          curr.nextTimerId === undefined
            ? { ...curr, nextTimerId: timer.id, updatedAt: ctx.nowIso() }
            : undefined
        )) ?? resumed
      );
    },
  };
  return plannerPort;
}
