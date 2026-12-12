import { EVENT_KILL_SWITCH_CHANGED, type KillSwitchChangedPayload } from '@neusym/contract-budget';
import {
  EVENT_GOAL_REVISED,
  EVENT_GOAL_STATUS_CHANGED,
  type GoalRevisedPayload,
  type GoalStatusChangedPayload,
} from '@neusym/contract-goals';
import { PLAN_BUDGET_BLOCKED, type PlannerPort, type PlanRecord } from '@neusym/contract-planner';
import { TIMER_SIGNAL_KIND } from '@neusym/contract-scheduler';
import {
  EVENT_SIGNAL_RESOLVED,
  EVENT_TASK_CHANGED,
  type SignalResolvedPayload,
  type TaskChangedPayload,
} from '@neusym/contract-tasks';
import type { KitInstance } from '@neusym/sdk';
import { PLANS_COLLECTION } from './constants.js';
import { handleTaskCompletedOrEnded } from './planning/advancement.js';
import { isEventDepthExceeded, pausePlanForEventDepth } from './planning/chain.js';
import { activeIdsOf } from './planning/dag.js';
import { spawnCheckOrStepTask } from './planning/dispatch.js';
import { applyGoalStatusChange } from './planning/goal-status.js';
import { cancelPendingTimer, hasBudgetCapacity, mutatePlan } from './store.js';
import type { PlannerRuntime } from './types.js';

export function createPlannerEvents(rt: PlannerRuntime, plannerPort: PlannerPort): NonNullable<KitInstance['events']> {
  const { handles, goals } = rt;
  return {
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
        await cancelPendingTimer(rt, ctx, d.data.nextTimerId);
        await mutatePlan(rt, ctx, d.id, (curr) =>
          curr.goalRevision < targetRevision
            ? { ...curr, stale: true, nextTimerId: undefined, updatedAt: ctx.nowIso() }
            : undefined
        );
      }
    },

    /** A goal was paused, resumed, achieved, reopened or cancelled: resume or cancel its plans. */
    [EVENT_GOAL_STATUS_CHANGED]: async (ev, ctx) => {
      const payload = (ev.payload ?? {}) as Partial<GoalStatusChangedPayload>;
      if (typeof payload.goalId !== 'string') return;
      await applyGoalStatusChange(rt, plannerPort, ctx, payload as GoalStatusChangedPayload);
    },

    [EVENT_TASK_CHANGED]: async (ev, ctx) => {
      const payload = (ev.payload ?? {}) as Partial<TaskChangedPayload>;
      if (typeof payload.taskId !== 'string' || payload.status === undefined) return;
      try {
        await handleTaskCompletedOrEnded(rt, plannerPort, ctx, payload as TaskChangedPayload);
      } catch (err) {
        // Refused for the event depth limit, the delivery would fail on every retry: pause the plan
        // with a code someone sees instead of leaving its next step pending for good.
        if (!isEventDepthExceeded(err) || !(await pausePlanForEventDepth(rt, ctx, payload.taskId, payload.goalId))) throw err;
      }
    },

    [EVENT_KILL_SWITCH_CHANGED]: async (ev, ctx) => {
      const payload = (ev.payload ?? {}) as Partial<KillSwitchChangedPayload>;
      if (payload.enabled !== false) return;
      // Plans the switch paused pick up where they stopped; one whose goal budget is still spent stays paused.
      const docs = await handles.storeFor(ctx).query<PlanRecord>(PLANS_COLLECTION, {
        index: 'by_status',
        values: ['paused'],
      });
      for (const d of docs) {
        if (d.data.haltCode !== PLAN_BUDGET_BLOCKED || d.data.stale) continue;
        if (!(await hasBudgetCapacity(rt, ctx, d.data.goalId))) continue;
        await plannerPort.setPlanStatus(ctx, d.data.id, 'active');
      }
    },

    [EVENT_SIGNAL_RESOLVED]: async (ev, ctx) => {
      const payload = (ev.payload ?? {}) as Partial<SignalResolvedPayload>;
      if (payload.kind !== TIMER_SIGNAL_KIND || typeof payload.ref !== 'string') return;
      const docs = await handles.storeFor(ctx).query<PlanRecord>(PLANS_COLLECTION, {
        index: 'by_status',
        values: ['active'],
      });
      const matched = docs.find((d) => d.data.nextTimerId === payload.ref)?.data;
      if (!matched || matched.stale || activeIdsOf(matched).length > 0) return;
      const goal = await goals.getGoal(ctx, matched.goalId);
      if (!goal || goal.status !== 'active') return;
      await spawnCheckOrStepTask(rt, ctx, matched, goal);
    },
  };
}
