import { BUDGET_CONTRACT, BUDGET_PORT, budgetScopeFor, type BudgetPort } from '@nsym/contract-budget';
import {
  EXECUTOR_POINTS,
  type ContextBuildInput,
  type HarnessStepInput,
} from '@nsym/contract-executor';
import {
  EVENT_GOAL_REVISED,
  GOALS_CONTRACT,
  GOALS_EVENTS,
  GOALS_PORT,
  type GoalRecord,
  type GoalRevisedPayload,
  type GoalsPort,
} from '@nsym/contract-goals';
import {
  PLAN_BUDGET_LIMIT_EXCEEDED,
  PLAN_CLOSED,
  PLAN_INACTIVE,
  PLAN_STALE_GOAL_REVISION,
  PLAN_STEP_FAILED,
  PLANNER_CONTRACT,
  PLANNER_PORT,
  type CreatePlanInput,
  type PlannerPort,
  type PlanRecord,
  type PlanStatus,
  type PlanStep,
  type RevisePlanInput,
} from '@nsym/contract-planner';
import { SCHEDULER_CONTRACT, SCHEDULER_PORT, TIMER_SIGNAL_KIND, type SchedulerPort } from '@nsym/contract-scheduler';
import {
  EVENT_SIGNAL_RESOLVED,
  EVENT_TASK_CHANGED,
  TASKS_CONTRACT,
  TASKS_EVENTS,
  TASKS_PORT,
  isTerminalTaskStatus,
  type SignalResolvedPayload,
  type TaskChangedPayload,
  type TasksPort,
} from '@nsym/contract-tasks';
import { StoreError, type ContextItem, type KitDefinition, type KitManifest, type RuntimeContext } from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const PLANNER_KIT: KitManifest = kitJson as KitManifest;

const PLANS_COLLECTION = 'plans' as const;
const MAX_CAS_RETRIES = 6;
const VALID_PLAN_STATUSES: readonly PlanStatus[] = ['active', 'completed', 'paused', 'cancelled'];
const POLICY_SOURCE = 'policy' as const;
const PLAN_CONTEXT_KIND = 'plan' as const;

function codedError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function isCasConflict(err: unknown): boolean {
  return err instanceof StoreError && err.code === 'CAS_CONFLICT';
}

function normalizeSteps(
  rawSteps: readonly { readonly id?: string; readonly title: string; readonly prompt: string }[] | undefined
): PlanStep[] {
  if (!rawSteps) return [];
  const seen = new Set<string>();
  return rawSteps.map((s, idx) => {
    const id = typeof s.id === 'string' && s.id.trim().length > 0 ? s.id.trim() : `step-${idx + 1}`;
    const title = typeof s.title === 'string' ? s.title.trim() : '';
    const prompt = typeof s.prompt === 'string' ? s.prompt.trim() : '';
    if (title.length === 0 || prompt.length === 0) {
      throw codedError('INVALID_PLAN', `Plan step "${id}" must have non-empty title and prompt.`);
    }
    if (seen.has(id)) {
      throw codedError('INVALID_PLAN', `Duplicate plan step id "${id}".`);
    }
    seen.add(id);
    return { id, title, prompt, status: 'pending' };
  });
}

function isNoActionOutput(structured: unknown): boolean {
  if (!structured || typeof structured !== 'object') return false;
  const obj = structured as Record<string, unknown>;
  return obj.noAction === true || obj.silent === true;
}

export const plannerKit: KitDefinition = {
  manifest: PLANNER_KIT,
  contracts: {
    ports: [PLANNER_CONTRACT, GOALS_CONTRACT, TASKS_CONTRACT, BUDGET_CONTRACT, SCHEDULER_CONTRACT],
    points: [...EXECUTOR_POINTS],
    events: [...GOALS_EVENTS, ...TASKS_EVENTS],
  },
  create(handles, config) {
    const goals = handles.requirePort<GoalsPort>(GOALS_PORT);
    const tasks = handles.requirePort<TasksPort>(TASKS_PORT);
    const budget = handles.requirePort<BudgetPort>(BUDGET_PORT);
    const scheduler = handles.requirePort<SchedulerPort>(SCHEDULER_PORT);

    const maxSubtasksPerGoal = typeof config.maxSubtasksPerGoal === 'number' ? config.maxSubtasksPerGoal : 12;
    const defaultCheckIntervalMs =
      typeof config.defaultCheckIntervalMs === 'number' ? config.defaultCheckIntervalMs : 60_000;

    const hasBudgetCapacity = async (ctx: RuntimeContext, goalId: string): Promise<boolean> => {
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
      return true;
    };

    const mutatePlan = async (
      ctx: RuntimeContext,
      planId: string,
      transform: (current: PlanRecord) => PlanRecord | undefined
    ): Promise<PlanRecord | undefined> => {
      const store = handles.storeFor(ctx);
      for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
        const doc = await store.get<PlanRecord>(PLANS_COLLECTION, planId);
        if (!doc) return undefined;
        const next = transform(doc.data);
        if (!next) return doc.data;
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
          });
          return next;
        } catch (err) {
          if (!isCasConflict(err) || attempt + 1 >= MAX_CAS_RETRIES) throw err;
        }
      }
      throw codedError('CAS_CONFLICT', `Could not update plan "${planId}" after concurrent modifications.`);
    };

    const pickActiveOrLatestPlanForGoal = (plans: readonly PlanRecord[]): PlanRecord | undefined => {
      const open = plans.find((p) => p.status === 'active' || p.status === 'paused');
      if (open) return open;
      return plans[plans.length - 1];
    };

    const spawnCheckOrStepTask = async (
      ctx: RuntimeContext,
      plan: PlanRecord,
      goal: GoalRecord,
      stepIndex?: number
    ): Promise<PlanRecord> => {
      if (
        plan.status !== 'active' ||
        plan.stale ||
        goal.status !== 'active' ||
        plan.subtasksCreated >= maxSubtasksPerGoal
      ) {
        return plan;
      }
      if (!(await hasBudgetCapacity(ctx, goal.id))) {
        return plan;
      }

      // review #52: claim the plan for the task before creating it, so a plan another caller claimed,
      // paused or marked stale meanwhile never gets an orphan task. The task id is derived from the
      // plan and its spawn count, so creating it again after a failure finds the same task.
      const now = ctx.nowIso();
      let taskId = '';
      let prompt = '';
      let previousTimerId: string | undefined;
      const claimable = (curr: PlanRecord): boolean =>
        curr.status === 'active' && !curr.stale && curr.activeTaskId === undefined && curr.subtasksCreated < maxSubtasksPerGoal;
      let claimed: PlanRecord | undefined;
      if (plan.goalKind === 'finite') {
        const pendingIdx = (curr: PlanRecord): number => stepIndex ?? curr.steps.findIndex((s) => s.status === 'pending');
        claimed = await mutatePlan(ctx, plan.id, (curr) => {
          const idx = pendingIdx(curr);
          if (!claimable(curr) || idx < 0 || idx >= curr.steps.length || curr.steps[idx]!.status !== 'pending') return undefined;
          taskId = `${curr.id}-task-${curr.subtasksCreated + 1}`;
          prompt = curr.steps[idx]!.prompt;
          return {
            ...curr,
            steps: curr.steps.map((s, i) => (i === idx ? { ...s, status: 'running' as const, taskId } : s)),
            activeTaskId: taskId,
            subtasksCreated: curr.subtasksCreated + 1,
            updatedAt: now,
          };
        });
      } else {
        // Continuous monitoring goal: spawn periodic check task
        claimed = await mutatePlan(ctx, plan.id, (curr) => {
          if (!claimable(curr)) return undefined;
          taskId = `${curr.id}-task-${curr.subtasksCreated + 1}`;
          prompt = curr.checkPrompt ?? goal.title;
          previousTimerId = curr.nextTimerId;
          return { ...curr, activeTaskId: taskId, nextTimerId: undefined, subtasksCreated: curr.subtasksCreated + 1, updatedAt: now };
        });
      }
      if (!claimed || claimed.activeTaskId !== taskId || taskId === '') return claimed ?? plan;

      try {
        await tasks.createTask(ctx, { id: taskId, prompt, goalId: goal.id });
      } catch (err) {
        // An earlier attempt of this same spawn already created it.
        if (isCasConflict(err) && (await tasks.getTask(ctx, taskId).catch(() => undefined)) !== undefined) return claimed;
        // Give the claim back, so the plan is not left waiting on a task that does not exist and a
        // redelivery can spawn it again.
        await mutatePlan(ctx, plan.id, (curr) =>
          curr.activeTaskId === taskId
            ? {
                ...curr,
                steps: curr.steps.map((s) =>
                  s.taskId === taskId ? { id: s.id, title: s.title, prompt: s.prompt, status: 'pending' as const } : s
                ),
                activeTaskId: undefined,
                ...(previousTimerId !== undefined ? { nextTimerId: previousTimerId } : {}),
                subtasksCreated: curr.subtasksCreated - 1,
                updatedAt: ctx.nowIso(),
              }
            : undefined
        ).catch(() => undefined);
        throw err;
      }
      return claimed;
    };

    const cancelPendingTimer = async (ctx: RuntimeContext, timerId: string | undefined): Promise<void> => {
      if (!timerId) return;
      try {
        await scheduler.cancelTimer(ctx, timerId);
      } catch {
        // Already fired or removed.
      }
    };

    const handleTaskCompletedOrEnded = async (ctx: RuntimeContext, payload: TaskChangedPayload): Promise<void> => {
      if (!isTerminalTaskStatus(payload.status)) return;
      const store = handles.storeFor(ctx);
      const candidates =
        payload.goalId !== undefined
          ? await store.query<PlanRecord>(PLANS_COLLECTION, { index: 'by_goal', values: [payload.goalId] })
          : await store.query<PlanRecord>(PLANS_COLLECTION, { index: 'by_status', values: ['active'] });

      // review #49: a plan that already recorded this task's end (a redelivery after the follow-up
      // failed) is matched too, so the next step or check is still started.
      const matched =
        candidates.find((d) => d.data.activeTaskId === payload.taskId)?.data ??
        candidates.find((d) => d.data.activeTaskId === undefined && d.data.lastTaskId === payload.taskId)?.data;
      if (!matched) return;

      const task = await tasks.getTask(ctx, payload.taskId);
      const now = ctx.nowIso();

      let transitioned: PlanRecord | undefined;
      for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
        const doc = await store.get<PlanRecord>(PLANS_COLLECTION, matched.id);
        if (!doc) return;
        if (doc.data.activeTaskId === undefined && doc.data.lastTaskId === payload.taskId) {
          transitioned = doc.data;
          break;
        }
        if (doc.data.activeTaskId !== payload.taskId) return;
        const curr = doc.data;

        if (curr.goalKind === 'finite') {
          const stepIdx = curr.steps.findIndex((s) => s.taskId === payload.taskId);
          const nextSteps = curr.steps.map((s, i) =>
            i === stepIdx
              ? {
                  ...s,
                  status: (payload.status === 'completed' ? 'completed' : 'failed') as 'completed' | 'failed',
                  ...(payload.status === 'completed' ? { completedAt: now } : {}),
                }
              : s
          );
          const allCompleted = payload.status === 'completed' && nextSteps.every((s) => s.status === 'completed');
          const nextStatus: PlanStatus =
            payload.status !== 'completed' ? 'paused' : allCompleted ? 'completed' : curr.status;
          const nextPlan: PlanRecord = {
            ...curr,
            status: nextStatus,
            steps: nextSteps,
            activeTaskId: undefined,
            lastTaskId: payload.taskId,
            // contract review #18: say why the plan paused itself, so a person knows what to resume.
            ...(payload.status !== 'completed' ? { haltCode: PLAN_STEP_FAILED } : {}),
            updatedAt: now,
          };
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
            });
            transitioned = nextPlan;
            break;
          } catch (err) {
            if (!isCasConflict(err) || attempt + 1 >= MAX_CAS_RETRIES) throw err;
          }
        } else {
          // Continuous goal check completed: keep plan & goal active!
          const nextOutcome =
            payload.status === 'completed'
              ? isNoActionOutput(task?.structuredOutput)
                ? ('no_action' as const)
                : ('action_taken' as const)
              : curr.lastCheckOutcome;
          const nextPlan: PlanRecord = {
            ...curr,
            activeTaskId: undefined,
            lastTaskId: payload.taskId,
            checksCompleted: payload.status === 'completed' ? curr.checksCompleted + 1 : curr.checksCompleted,
            ...(nextOutcome !== undefined ? { lastCheckOutcome: nextOutcome } : {}),
            lastCheckAt: now,
            updatedAt: now,
          };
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
      if (transitioned.subtasksCreated >= maxSubtasksPerGoal) {
        // contract review #18: out of subtasks, the plan pauses with a reason instead of staying
        // active with nothing scheduled.
        await mutatePlan(ctx, transitioned.id, (curr) =>
          curr.status === 'active' && curr.activeTaskId === undefined
            ? { ...curr, status: 'paused', haltCode: PLAN_BUDGET_LIMIT_EXCEEDED, nextTimerId: undefined, updatedAt: ctx.nowIso() }
            : undefined
        );
        return;
      }
      if (!(await hasBudgetCapacity(ctx, goal.id))) return;

      if (transitioned.goalKind === 'finite') {
        await spawnCheckOrStepTask(ctx, transitioned, goal);
        return;
      }

      // Schedule next periodic monitoring check timer (do not set taskId: planner listener creates next check task)
      if (transitioned.nextTimerId !== undefined) return;
      const delayMs = transitioned.checkIntervalMs ?? defaultCheckIntervalMs;
      // Named after the check that ended, so a redelivery schedules the same timer, not a second one.
      const timer = await scheduler.scheduleTimer(ctx, {
        id: `${payload.taskId}-next-check`,
        delayMs,
        purpose: `plan:${transitioned.id}:check:${transitioned.checksCompleted + 1}`,
      });
      await mutatePlan(ctx, transitioned.id, (curr) =>
        curr.status === 'active' && !curr.stale && curr.activeTaskId === undefined && curr.nextTimerId === undefined
          ? { ...curr, nextTimerId: timer.id, updatedAt: ctx.nowIso() }
          : undefined
      );
    };

    const plannerPort: PlannerPort = {
      async createPlan(ctx: RuntimeContext, input: CreatePlanInput): Promise<PlanRecord> {
        const goalId = typeof input.goalId === 'string' ? input.goalId.trim() : '';
        if (goalId.length === 0) {
          throw codedError('INVALID_PLAN', 'Plan requires a non-empty goalId.');
        }
        const goal = await goals.getGoal(ctx, goalId);
        if (!goal) {
          throw codedError('GOAL_NOT_FOUND', `Goal "${goalId}" not found.`);
        }
        if (goal.status === 'cancelled') {
          throw codedError('GOAL_CANCELLED', `Goal "${goalId}" is cancelled.`);
        }

        const existingDocs = await handles.storeFor(ctx).query<PlanRecord>(PLANS_COLLECTION, {
          index: 'by_goal',
          values: [goal.id],
        });
        if (existingDocs.some((d) => d.data.status === 'active' || d.data.status === 'paused')) {
          throw codedError('PLAN_ALREADY_EXISTS', `Goal "${goal.id}" already has an open plan.`);
        }

        const steps = normalizeSteps(input.steps);
        if (goal.kind === 'finite' && steps.length === 0) {
          throw codedError('INVALID_PLAN', 'A finite goal plan must declare at least one step.');
        }

        const interval =
          input.checkIntervalMs !== undefined
            ? input.checkIntervalMs
            : goal.kind === 'continuous'
              ? defaultCheckIntervalMs
              : undefined;
        if (interval !== undefined && (!Number.isInteger(interval) || interval < 1_000)) {
          throw codedError('INVALID_PLAN', 'checkIntervalMs must be an integer >= 1000.');
        }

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
          ...(interval !== undefined ? { checkIntervalMs: interval } : {}),
          ...(goal.kind === 'continuous'
            ? { checkPrompt: input.checkPrompt?.trim() || goal.title }
            : {}),
          checksCompleted: 0,
          subtasksCreated: 0,
          createdAt: now,
          updatedAt: now,
        };

        await handles.storeFor(ctx).commit({
          writes: [
            {
              kind: 'put',
              collection: PLANS_COLLECTION,
              id: plan.id,
              data: plan as unknown as Record<string, unknown>,
              expectedVersion: 0,
            },
          ],
        });

        const startImmediately = input.startImmediately !== false;
        if (startImmediately && goal.status === 'active') {
          return spawnCheckOrStepTask(ctx, plan, goal);
        }
        if (!startImmediately && goal.kind === 'continuous' && goal.status === 'active') {
          const timer = await scheduler.scheduleTimer(ctx, {
            delayMs: plan.checkIntervalMs ?? defaultCheckIntervalMs,
            purpose: `plan:${plan.id}:check:1`,
          });
          return (
            (await mutatePlan(ctx, plan.id, (curr) => ({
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
        const existing = await plannerPort.getPlan(ctx, planId);
        if (!existing) {
          throw codedError('PLAN_NOT_FOUND', `Plan "${planId}" not found.`);
        }
        const goal = await goals.getGoal(ctx, existing.goalId);
        if (!goal) {
          throw codedError('GOAL_NOT_FOUND', `Goal "${existing.goalId}" not found.`);
        }
        if (patch.checkIntervalMs !== undefined && (!Number.isInteger(patch.checkIntervalMs) || patch.checkIntervalMs < 1_000)) {
          throw codedError('INVALID_PLAN', 'checkIntervalMs must be an integer >= 1000.');
        }

        await cancelPendingTimer(ctx, existing.nextTimerId);
        const nextSteps = patch.steps !== undefined ? normalizeSteps(patch.steps) : existing.steps;
        const now = ctx.nowIso();

        const revised = (await mutatePlan(ctx, planId, (curr) => ({
          ...curr,
          goalRevision: goal.revision,
          stale: false,
          nextTimerId: undefined,
          steps: nextSteps,
          ...(patch.checkIntervalMs !== undefined ? { checkIntervalMs: patch.checkIntervalMs } : {}),
          ...(patch.checkPrompt !== undefined ? { checkPrompt: patch.checkPrompt.trim() } : {}),
          updatedAt: now,
        })))!;

        if (
          revised.goalKind === 'continuous' &&
          revised.status === 'active' &&
          goal.status === 'active' &&
          revised.activeTaskId === undefined &&
          revised.subtasksCreated < maxSubtasksPerGoal
        ) {
          const timer = await scheduler.scheduleTimer(ctx, {
            delayMs: revised.checkIntervalMs ?? defaultCheckIntervalMs,
            purpose: `plan:${revised.id}:check:${revised.checksCompleted + 1}`,
          });
          return (
            (await mutatePlan(ctx, revised.id, (curr) =>
              curr.status === 'active' && !curr.stale && curr.activeTaskId === undefined
                ? { ...curr, nextTimerId: timer.id, updatedAt: ctx.nowIso() }
                : undefined
            )) ?? revised
          );
        }
        return revised;
      },

      async setPlanStatus(ctx: RuntimeContext, planId: string, status: PlanStatus): Promise<PlanRecord> {
        if (!VALID_PLAN_STATUSES.includes(status)) {
          throw codedError('INVALID_PLAN', `Invalid plan status "${String(status)}".`);
        }
        const existing = await plannerPort.getPlan(ctx, planId);
        if (!existing) {
          throw codedError('PLAN_NOT_FOUND', `Plan "${planId}" not found.`);
        }
        // contract review #18: a completed or cancelled plan is closed for good.
        if (existing.status === 'completed' || existing.status === 'cancelled') {
          if (existing.status === status) return existing;
          throw codedError(PLAN_CLOSED, `Plan "${planId}" is ${existing.status} and cannot be moved to "${status}".`);
        }
        if (status === 'paused' || status === 'cancelled' || status === 'completed') {
          await cancelPendingTimer(ctx, existing.nextTimerId);
          return (await mutatePlan(ctx, planId, (curr) => ({
            ...curr,
            status,
            nextTimerId: undefined,
            updatedAt: ctx.nowIso(),
          })))!;
        }
        if (existing.status === 'active') return existing;

        // Resuming a paused plan (contract review #18): it picks up where it stopped.
        if (existing.subtasksCreated >= maxSubtasksPerGoal) {
          throw codedError(
            PLAN_BUDGET_LIMIT_EXCEEDED,
            `Plan "${planId}" used its ${maxSubtasksPerGoal} subtasks; it cannot resume.`
          );
        }
        const { haltCode: _cleared, ...rest } = existing;
        const resumed = (await mutatePlan(ctx, planId, (curr) => {
          if (curr.status !== 'paused') return undefined;
          const { haltCode: _old, ...open } = curr;
          return {
            ...open,
            status: 'active' as const,
            // A finite plan tries its failed step again.
            steps: curr.steps.map((s) => (s.status === 'failed' ? { id: s.id, title: s.title, prompt: s.prompt, status: 'pending' as const } : s)),
            updatedAt: ctx.nowIso(),
          };
        })) ?? { ...rest, status: 'active' as const };
        const goal = await goals.getGoal(ctx, resumed.goalId);
        if (!goal || goal.status !== 'active' || resumed.stale || resumed.activeTaskId !== undefined) return resumed;
        if (resumed.goalKind === 'finite') return spawnCheckOrStepTask(ctx, resumed, goal);
        if (resumed.nextTimerId !== undefined) return resumed;
        const timer = await scheduler.scheduleTimer(ctx, {
          delayMs: resumed.checkIntervalMs ?? defaultCheckIntervalMs,
          purpose: `plan:${resumed.id}:check:${resumed.checksCompleted + 1}`,
        });
        return (
          (await mutatePlan(ctx, resumed.id, (curr) =>
            curr.status === 'active' && !curr.stale && curr.activeTaskId === undefined && curr.nextTimerId === undefined
              ? { ...curr, nextTimerId: timer.id, updatedAt: ctx.nowIso() }
              : undefined
          )) ?? resumed
        );
      },
    };

    return {
      ports: { [PLANNER_PORT]: plannerPort },
      collectors: {
        'active-plan': async (ctx: RuntimeContext, input: ContextBuildInput): Promise<readonly ContextItem[]> => {
          if (!input?.goalId) return [];
          const plan = await plannerPort.getPlanForGoal(ctx, input.goalId);
          if (!plan) return [];
          return [
            {
              id: `plan:${plan.id}:r${plan.goalRevision}`,
              source: POLICY_SOURCE,
              tenantId: ctx.tenantId,
              kind: PLAN_CONTEXT_KIND,
              content: {
                planId: plan.id,
                goalId: plan.goalId,
                goalKind: plan.goalKind,
                goalRevision: plan.goalRevision,
                stale: plan.stale,
                status: plan.status,
                steps: plan.steps,
                checksCompleted: plan.checksCompleted,
                subtasksCreated: plan.subtasksCreated,
                ...(plan.checkIntervalMs !== undefined ? { checkIntervalMs: plan.checkIntervalMs } : {}),
                ...(plan.lastCheckOutcome !== undefined ? { lastCheckOutcome: plan.lastCheckOutcome } : {}),
              },
              tainted: false,
            },
          ];
        },
      },
      guards: {
        'plan-progress': async ({ ctx }, input: HarnessStepInput) => {
          if (!input?.goalId) return { decision: 'abstain' };
          const plan = await plannerPort.getPlanForGoal(ctx, input.goalId);
          if (!plan) return { decision: 'abstain' };
          if (plan.stale) {
            return {
              decision: 'deny',
              code: PLAN_STALE_GOAL_REVISION,
              reason: `Plan "${plan.id}" targets stale goal revision ${plan.goalRevision} and must be revised before continuing.`,
            };
          }
          if (plan.status === 'paused' || plan.status === 'cancelled') {
            return {
              decision: 'deny',
              code: PLAN_INACTIVE,
              reason: `Plan "${plan.id}" is "${plan.status}".`,
            };
          }
          return { decision: 'abstain' };
        },
      },
      events: {
        [EVENT_GOAL_REVISED]: async (ev, ctx) => {
          const payload = (ev.payload ?? {}) as Partial<GoalRevisedPayload>;
          if (typeof payload.goalId !== 'string' || typeof payload.revision !== 'number') return;
          const targetRevision = payload.revision;
          const docs = await handles.storeFor(ctx).query<PlanRecord>(PLANS_COLLECTION, {
            index: 'by_goal',
            values: [payload.goalId],
          });
          for (const d of docs) {
            if (d.data.status !== 'active' && d.data.status !== 'paused') continue;
            if (d.data.goalRevision >= targetRevision) continue;
            await cancelPendingTimer(ctx, d.data.nextTimerId);
            await mutatePlan(ctx, d.id, (curr) =>
              curr.goalRevision < targetRevision
                ? { ...curr, stale: true, nextTimerId: undefined, updatedAt: ctx.nowIso() }
                : undefined
            );
          }
        },

        [EVENT_TASK_CHANGED]: async (ev, ctx) => {
          const payload = (ev.payload ?? {}) as Partial<TaskChangedPayload>;
          if (typeof payload.taskId !== 'string' || payload.status === undefined) return;
          await handleTaskCompletedOrEnded(ctx, payload as TaskChangedPayload);
        },

        [EVENT_SIGNAL_RESOLVED]: async (ev, ctx) => {
          const payload = (ev.payload ?? {}) as Partial<SignalResolvedPayload>;
          if (payload.kind !== TIMER_SIGNAL_KIND || typeof payload.ref !== 'string') return;
          const docs = await handles.storeFor(ctx).query<PlanRecord>(PLANS_COLLECTION, {
            index: 'by_status',
            values: ['active'],
          });
          const matched = docs.find((d) => d.data.nextTimerId === payload.ref)?.data;
          if (!matched || matched.stale || matched.activeTaskId !== undefined) return;
          const goal = await goals.getGoal(ctx, matched.goalId);
          if (!goal || goal.status !== 'active') return;
          await spawnCheckOrStepTask(ctx, matched, goal);
        },
      },
    };
  },
};

export function createPlannerKit(): KitDefinition {
  return plannerKit;
}

export default plannerKit;
