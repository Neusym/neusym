import type { PlanRecord } from '@neusym/contract-planner';
import type { RuntimeContext } from '@neusym/sdk';
import { mutatePlan } from '../store.js';
import type { PlannerRuntime } from '../types.js';
import { withPlanChain } from './chain.js';
import { activeIdsOf } from './dag.js';

/**
 * Sets the timer of a continuous plan's next check and records it on the plan, unless the plan stopped,
 * went stale, started a check or got a timer meanwhile (undefined then, and the timer fires for no one).
 *
 * Each check follows the timer before it, so a timer set as deep in the event chain as the check that
 * just ended would sit deeper every round, and the plan would stop at the kernel's event depth limit
 * after a few checks. The first timer is set from the plan's own place, and each later one keeps the
 * place of the one before, for as long as the plan runs.
 */
export async function scheduleNextCheck(
  rt: PlannerRuntime,
  ctx: RuntimeContext,
  plan: PlanRecord,
  opts: { readonly id?: string; readonly delayMs?: number } = {}
): Promise<PlanRecord | undefined> {
  const { lastTimerId } = plan;
  const set = (c: RuntimeContext) =>
    rt.scheduler.scheduleTimer(c, {
      ...(opts.id !== undefined ? { id: opts.id } : {}),
      delayMs: opts.delayMs ?? plan.checkIntervalMs ?? rt.defaultCheckIntervalMs,
      purpose: `plan:${plan.id}:check:${plan.checksCompleted + 1}`,
      ...(lastTimerId !== undefined ? { continues: lastTimerId } : {}),
    });
  const timer = await (lastTimerId !== undefined ? set(ctx) : withPlanChain(rt, ctx, plan, set));
  return mutatePlan(rt, ctx, plan.id, (curr) =>
    curr.status === 'active' && !curr.stale && activeIdsOf(curr).length === 0 && curr.nextTimerId === undefined
      ? { ...curr, nextTimerId: timer.id, lastTimerId: timer.id, updatedAt: ctx.nowIso() }
      : undefined
  );
}
