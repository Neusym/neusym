import type { GoalStatusChangedPayload } from '@neusym/contract-goals';
import { CODE_PLAN_TRIAL_DENIED, type PlannerPort, type PlanRecord } from '@neusym/contract-planner';
import type { RuntimeContext } from '@neusym/sdk';
import { PLANS_COLLECTION } from '../constants.js';
import { assertNotTrialContext } from '../store.js';
import type { PlannerRuntime } from '../types.js';
import { activeIdsOf } from './dag.js';
import { spawnCheckOrStepTask } from './dispatch.js';

const isTrialDenial = (err: unknown): boolean => (err as { code?: unknown } | null)?.code === CODE_PLAN_TRIAL_DENIED;

/**
 * Applies a `goal.status_changed` to the goal's plans. The goal's current status decides, so a
 * redelivered or out-of-order event never revives or cancels a plan by mistake:
 * - `cancelled`: every open (`active` or `paused`) plan is cancelled, its running step tasks halted
 *   with `PLAN_CANCELLED` and its timer cancelled;
 * - `active` (resumed or reopened): every active, current plan picks up where it stopped. A finite
 *   plan dispatches its ready steps; a continuous plan runs the check that came due while the goal
 *   was not active, unless its next check timer is still waiting;
 * - `paused` or `achieved`: nothing, because the planner starts no work for a goal that is not active.
 * A change made from a live sandbox trial task moves no plan (`assertNotTrialContext`).
 */
export const applyGoalStatusChange = async (
  rt: PlannerRuntime,
  plannerPort: PlannerPort,
  ctx: RuntimeContext,
  payload: GoalStatusChangedPayload
): Promise<void> => {
  const goal = await rt.goals.getGoal(ctx, payload.goalId);
  if (!goal || (goal.status !== 'cancelled' && goal.status !== 'active')) return;
  try {
    await assertNotTrialContext(rt, ctx);
  } catch (err) {
    if (isTrialDenial(err)) return;
    throw err;
  }
  const docs = await rt.handles.storeFor(ctx).query<PlanRecord>(PLANS_COLLECTION, {
    index: 'by_goal',
    values: [goal.id],
  });

  if (goal.status === 'cancelled') {
    for (const d of docs) {
      if (d.data.status !== 'active' && d.data.status !== 'paused') continue;
      await plannerPort.setPlanStatus(ctx, d.data.id, 'cancelled');
    }
    return;
  }

  for (const d of docs) {
    const plan = d.data;
    if (plan.status !== 'active' || plan.stale) continue;
    if (plan.goalKind === 'continuous') {
      if (activeIdsOf(plan).length > 0) continue;
      if (plan.nextTimerId !== undefined) {
        const timer = await rt.scheduler.getTimer(ctx, plan.nextTimerId);
        if (timer?.status === 'scheduled') continue;
      }
    }
    await spawnCheckOrStepTask(rt, ctx, plan, goal);
  }
};
