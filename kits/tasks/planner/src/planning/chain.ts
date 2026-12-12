import { MAX_PLAN_REPLANS, PLAN_EVENT_DEPTH_EXCEEDED, type PlanRecord } from '@neusym/contract-planner';
import {
  CODE_EVENT_CHAIN_ANCHOR_NOT_FOUND,
  CODE_EVENT_CHAIN_BUDGET_SPENT,
  MAX_EVENT_CHAIN_ANCHOR_BUDGET,
  type RuntimeContext,
} from '@neusym/sdk';
import { PLANS_COLLECTION } from '../constants.js';
import { mutatePlan } from '../store.js';
import type { PlannerRuntime } from '../types.js';
import { activeIdsOf } from './dag.js';

/** The kernel's refusal of a commit past its event depth limit. */
const EVENT_DEPTH_EXCEEDED = 'EVENT_DEPTH_EXCEEDED';

export const isEventDepthExceeded = (err: unknown): boolean =>
  (err as { code?: unknown } | null)?.code === EVENT_DEPTH_EXCEEDED;

/** Resumes kept back from a plan's dispatch budget, so pausing it can still publish its event. */
const PAUSE_RESERVE = 4;

/**
 * A finite plan's event chain anchor: its steps are dispatched one hop below the place it was created
 * in, whatever the depth of the event that made a step ready. Its budget covers every subtask the
 * plan may create (`maxSubtasksPerGoal`), its replans and a reserve; the planner's own allowance
 * pauses the plan before the anchor runs out. Undefined without `handles.eventChains` (a planner in
 * a worker isolate), and the plan then dispatches as deep as the event at hand.
 */
export async function anchorPlanChain(rt: PlannerRuntime, ctx: RuntimeContext): Promise<string | undefined> {
  const chains = rt.handles.eventChains;
  if (chains === undefined) return undefined;
  const budget = Math.min(MAX_EVENT_CHAIN_ANCHOR_BUDGET, rt.maxSubtasksPerGoal + MAX_PLAN_REPLANS + PAUSE_RESERVE);
  return chains.anchor(ctx, { budget });
}

/**
 * Runs `fn` from the plan's place in its event chain when it has one with budget left, else with
 * `ctx` as it is (as plans always did). Errors of `fn` itself pass through.
 */
export async function withPlanChain<T>(
  rt: PlannerRuntime,
  ctx: RuntimeContext,
  plan: Pick<PlanRecord, 'chainAnchorId'>,
  fn: (ctx: RuntimeContext) => Promise<T>
): Promise<T> {
  const chains = rt.handles.eventChains;
  if (plan.chainAnchorId === undefined || chains === undefined) return fn(ctx);
  let entered = false;
  try {
    return await chains.resume(ctx, plan.chainAnchorId, (anchored) => {
      entered = true;
      return fn(anchored);
    });
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (!entered && (code === CODE_EVENT_CHAIN_BUDGET_SPENT || code === CODE_EVENT_CHAIN_ANCHOR_NOT_FOUND)) return fn(ctx);
    throw err;
  }
}

/**
 * The work that follows task `taskId` was refused for the kernel's event depth limit: its delivery
 * would fail the same way on every retry, holding the plan's next step back for good with no sign.
 * Pause the active plan running or having run that task with `PLAN_EVENT_DEPTH_EXCEEDED` instead,
 * publishing `plan.budget_exhausted` from the plan's place in its chain when it has one (so alerts
 * see it), else without the event the kernel would refuse. `setPlanStatus(..., 'active')` resumes
 * it from the caller's context. False when no active plan has the task.
 */
export async function pausePlanForEventDepth(
  rt: PlannerRuntime,
  ctx: RuntimeContext,
  taskId: string,
  goalId: string | undefined
): Promise<boolean> {
  const store = rt.handles.storeFor(ctx);
  const candidates =
    goalId !== undefined
      ? await store.query<PlanRecord>(PLANS_COLLECTION, { index: 'by_goal', values: [goalId] })
      : await store.query<PlanRecord>(PLANS_COLLECTION, { index: 'by_status', values: ['active'] });
  const plan = candidates
    .map((d) => d.data)
    .find(
      (p) =>
        p.status === 'active' &&
        (activeIdsOf(p).includes(taskId) || p.activeReplanTaskId === taskId || p.steps.some((s) => s.taskId === taskId))
    );
  if (plan === undefined) return false;
  const pause = (c: RuntimeContext, withoutEvents: boolean) =>
    mutatePlan(
      rt,
      c,
      plan.id,
      (curr) =>
        curr.status === 'active'
          ? { ...curr, status: 'paused', haltCode: PLAN_EVENT_DEPTH_EXCEEDED, nextTimerId: undefined, updatedAt: c.nowIso() }
          : undefined,
      { withoutEvents }
    );
  try {
    await withPlanChain(rt, ctx, plan, (c) => pause(c, false));
  } catch (err) {
    if (!isEventDepthExceeded(err)) throw err;
    await pause(ctx, true);
  }
  return true;
}
