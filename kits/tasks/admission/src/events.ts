import type { AdmissionRecord } from '@neusym/contract-admission';
import { EVENT_KILL_SWITCH_CHANGED, type KillSwitchChangedPayload } from '@neusym/contract-budget';
import { EVENT_GOAL_STATUS_CHANGED } from '@neusym/contract-goals';
import { EVENT_PLAN_BUDGET_EXHAUSTED, EVENT_PLAN_COMPLETED, EVENT_PLAN_STEP_FAILED } from '@neusym/contract-planner';
import { TIMER_SIGNAL_KIND } from '@neusym/contract-scheduler';
import {
  EVENT_SIGNAL_RESOLVED,
  EVENT_TASK_CHANGED,
  isTerminalTaskStatus,
  type SignalResolvedPayload,
  type TaskChangedPayload,
} from '@neusym/contract-tasks';
import type { KitInstance, RuntimeContext } from '@neusym/sdk';
import { inChainOf } from './chain.js';
import { ADMISSIONS_COLLECTION, DAY_TIMER_PREFIX, START_TIMER_PREFIX } from './constants.js';
import { runQueuePass } from './queue.js';
import type { AdmissionRuntime } from './types.js';

/** Whether an id is one admission created work under (`adm_<hash>-goal`, `adm_<hash>-task`). */
const isAdmittedWork = (id: unknown): id is string => typeof id === 'string' && /^adm_[0-9a-f]{32}-(goal|task)$/.test(id);

/**
 * What moves the queue without anyone running a command: the end of admitted work (its plan
 * completed or failed, its goal settled, its task finished), the kill switch going off, the start of a
 * new day for sources with a daily limit, and a start that was not finished in time. Each runs a queue
 * pass, which gives back places of work that ended, finishes such starts and starts what waits.
 */
export function createAdmissionEvents(rt: AdmissionRuntime): NonNullable<KitInstance['events']> {
  /** A pass after admitted work (`adm_<hash>-goal`, `adm_<hash>-task`) ended. */
  const passAfter = async (workId: string, ctx: RuntimeContext) => {
    try {
      await runQueuePass(rt, ctx);
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code !== 'EVENT_DEPTH_EXCEEDED') throw err;
      // The work ended as deep as events may go. The queue moves on from where the work was submitted.
      const doc = await rt.handles.storeFor(ctx).get<AdmissionRecord>(ADMISSIONS_COLLECTION, workId.replace(/-(goal|task)$/, ''));
      if (!doc) throw err;
      await inChainOf(rt, ctx, doc.data, (c) => runQueuePass(rt, c));
    }
  };
  const onGoal = async (goalId: unknown, ctx: RuntimeContext) => {
    if (isAdmittedWork(goalId)) await passAfter(goalId, ctx);
  };
  return {
    [EVENT_PLAN_COMPLETED]: async (ev, ctx) => onGoal((ev.payload as { goalId?: unknown } | undefined)?.goalId, ctx),
    [EVENT_PLAN_STEP_FAILED]: async (ev, ctx) => onGoal((ev.payload as { goalId?: unknown } | undefined)?.goalId, ctx),
    [EVENT_PLAN_BUDGET_EXHAUSTED]: async (ev, ctx) => onGoal((ev.payload as { goalId?: unknown } | undefined)?.goalId, ctx),
    [EVENT_GOAL_STATUS_CHANGED]: async (ev, ctx) => onGoal((ev.payload as { goalId?: unknown } | undefined)?.goalId, ctx),
    [EVENT_TASK_CHANGED]: async (ev, ctx) => {
      const payload = (ev.payload ?? {}) as Partial<TaskChangedPayload>;
      if (payload.status === undefined || !isTerminalTaskStatus(payload.status)) return;
      // An admitted task that ended, or a step of an admitted plan (a cancelled plan's steps end).
      if (isAdmittedWork(payload.taskId)) await passAfter(payload.taskId, ctx);
      else await onGoal(payload.goalId, ctx);
    },
    [EVENT_KILL_SWITCH_CHANGED]: async (ev, ctx) => {
      if (((ev.payload ?? {}) as Partial<KillSwitchChangedPayload>).enabled === false) await runQueuePass(rt, ctx);
    },
    [EVENT_SIGNAL_RESOLVED]: async (ev, ctx) => {
      const signal = (ev.payload ?? {}) as Partial<SignalResolvedPayload>;
      if (signal.kind !== TIMER_SIGNAL_KIND || typeof signal.ref !== 'string') return;
      if (signal.ref.startsWith(DAY_TIMER_PREFIX) || signal.ref.startsWith(START_TIMER_PREFIX)) await runQueuePass(rt, ctx);
    },
  };
}
