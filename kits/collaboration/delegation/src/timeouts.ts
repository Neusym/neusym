import {
  CODE_DELEGATION_TIMEOUT_UNSCHEDULABLE,
  DELEGATION_BARRIER_WAIT_KIND,
  EVENT_DELEGATION_BARRIER_TIMED_OUT,
  HALT_DELEGATION_WAIT_TIMED_OUT,
  type DelegationBarrierRecord,
  type DelegationBarrierTimedOutPayload,
} from '@neusym/contract-delegation';
import { SCHEDULER_PORT, type SchedulerPort } from '@neusym/contract-scheduler';
import { toolRefusal } from '@neusym/contract-tools';
import { withCasRetry } from '@neusym/lib-kit-helpers';
import type { RuntimeContext } from '@neusym/sdk';
import { loadDelegationsInOrder } from './batches.js';
import { BARRIERS_COLLECTION, DELEGATION_KIT, MAX_CAS_RETRIES } from './constants.js';
import { codedError } from './helpers.js';
import { haltChildBestEffort } from './lifecycle.js';
import type { DelegationRuntime } from './types.js';

/** The wait deadline asked for (`timeoutMs`), else the kit's `defaultWaitTimeoutMs`, else none. */
export function resolveWaitTimeoutMs(rt: DelegationRuntime, raw: unknown): number | undefined {
  if (raw === undefined) return rt.defaultWaitTimeoutMs;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1) {
    throw toolRefusal('INVALID_DELEGATION_BARRIER', 'timeoutMs must be a positive integer number of milliseconds.');
  }
  return raw;
}

/**
 * Schedules the timer that keeps a deadline, or refuses: a deadline nothing will ever fire is a
 * promise the kit cannot keep, so it is never recorded silently.
 */
export async function scheduleDeadline(
  rt: DelegationRuntime,
  ctx: RuntimeContext,
  timerId: string,
  dueAtMs: number,
  purpose: string
): Promise<void> {
  const scheduler = rt.handles.getPort<SchedulerPort>(SCHEDULER_PORT);
  if (!scheduler) {
    throw codedError(
      CODE_DELEGATION_TIMEOUT_UNSCHEDULABLE,
      `A ${purpose} deadline needs ${SCHEDULER_PORT}, which is not bound; nothing was recorded.`
    );
  }
  try {
    await scheduler.scheduleTimer(ctx, { id: timerId, dueAtMs, purpose });
  } catch (err) {
    throw codedError(
      CODE_DELEGATION_TIMEOUT_UNSCHEDULABLE,
      `The ${purpose} deadline could not be scheduled (${err instanceof Error ? err.message : String(err)}); nothing was recorded.`
    );
  }
}

/**
 * Fires a barrier's deadline: when the barrier is still waiting at `expiresAtMs`, its children
 * that are still running are halted with `HALT_DELEGATION_WAIT_TIMED_OUT`. Their delegations then
 * fail through `task.changed`, which settles the barrier and wakes the parent. The barrier is
 * marked `timedOut` and `delegation.barrier_timed_out` is emitted once; a repeated or early timer
 * changes nothing (a repeat only re-halts children a crash left running).
 */
export async function expireBarrier(rt: DelegationRuntime, ctx: RuntimeContext, barrierId: string): Promise<void> {
  const store = rt.handles.storeFor(ctx);
  const seed = `${ctx.runId ?? ctx.taskId ?? ctx.traceId}:${barrierId}`;
  const barrier = await withCasRetry(
    { attempts: MAX_CAS_RETRIES, seed },
    async (): Promise<DelegationBarrierRecord | undefined> => {
      const doc = await store.get<DelegationBarrierRecord>(BARRIERS_COLLECTION, barrierId);
      if (!doc) return undefined;
      const b = doc.data;
      if (b.status !== 'waiting' || b.expiresAtMs === undefined || ctx.nowMs() < b.expiresAtMs) return undefined;
      const running = (await loadDelegationsInOrder(rt, ctx, b.delegationIds)).filter((r) => r.status === 'active');
      if (running.length === 0) return undefined;
      if (b.timedOut === true) return b;
      const marked: DelegationBarrierRecord = { ...b, timedOut: true };
      await store.commit({
        writes: [
          {
            kind: 'put',
            collection: BARRIERS_COLLECTION,
            id: b.id,
            data: marked as unknown as Record<string, unknown>,
            expectedVersion: doc.version,
          },
        ],
        events: [
          {
            type: EVENT_DELEGATION_BARRIER_TIMED_OUT,
            source: DELEGATION_KIT.id,
            traceId: ctx.traceId,
            payload: {
              kind: DELEGATION_BARRIER_WAIT_KIND,
              ref: b.id,
              taskId: b.parentTaskId,
              decision: HALT_DELEGATION_WAIT_TIMED_OUT,
            } satisfies DelegationBarrierTimedOutPayload,
          },
        ],
      });
      return marked;
    }
  );
  if (!barrier) return;
  for (const rec of await loadDelegationsInOrder(rt, ctx, barrier.delegationIds)) {
    if (rec.status !== 'active') continue;
    await haltChildBestEffort(
      rt,
      ctx,
      rec.childTaskId,
      HALT_DELEGATION_WAIT_TIMED_OUT,
      `Parent task "${barrier.parentTaskId}" stopped waiting for this delegation: its wait deadline passed.`
    );
  }
}
