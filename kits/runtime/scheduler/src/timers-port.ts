import { PLATFORM_CONTEXT_TENANT, type JobLease } from '@neusym/contract-queue';
import {
  EVENT_SCHEDULE_TICK,
  TIMER_FIRED,
  TIMER_SIGNAL_KIND,
  type ScheduleTickPayload,
} from '@neusym/contract-scheduler';
import { EVENT_SIGNAL_RESOLVED, type SignalResolvedPayload } from '@neusym/contract-tasks';
import type { FireDueOptions, FireOutcome, FireReport, TimersPort } from '@neusym/contract-timers';
import type { EventInput, RuntimeContext } from '@neusym/sdk';
import { NOT_DUE_YET, SCHEDULER_KIT, TIMER_QUEUE, TIMERS_COLLECTION } from './constants.js';
import { isCasConflict } from './helpers.js';
import { reviveOrphanedTimers } from './jobs.js';
import type { SchedulerRuntime, StoredTimer, TimerJobPayload } from './types.js';

/**
 * Fires one leased timer in its own tenant: the record turns `fired` (or, for a repeating schedule,
 * moves to its next tick) and its `signal.resolved` is committed with that change, then the job is
 * done (or given back until the next tick). A timer that is no longer scheduled (cancelled, fired
 * by an earlier attempt) is let go; one not due yet keeps its job until it is, and one not stored
 * (yet) is tried again. The job is answered under `sweep`, the context its lease was taken with.
 */
export const fireOne = async (rt: SchedulerRuntime, sweep: RuntimeContext, lease: JobLease<TimerJobPayload>): Promise<FireOutcome> => {
  const { handles, retryAfterMs, issueContext, queue } = rt;
  const tenantId = lease.job.tenantId;
  const timerId = typeof lease.job.payload?.timerId === 'string' ? lease.job.payload.timerId : lease.job.key;
  try {
    const lookup = issueContext({ tenantId });
    const doc = await handles.storeFor(lookup).get<StoredTimer>(TIMERS_COLLECTION, timerId);
    if (!doc) {
      // Not stored yet (a timer's job is queued before its record) or never stored (its schedule
      // call failed): tried again later; a job whose timer never appears dies and is let go.
      const error = `Timer "${timerId}" is not stored (yet).`;
      await queue.fail(sweep, lease, { error, retryAfterMs }).catch(() => undefined);
      return { tenantId, timerId, outcome: 'retry', error };
    }
    if (doc.data.status !== 'scheduled') {
      await queue.complete(sweep, lease);
      return { tenantId, timerId, outcome: 'skipped' };
    }
    // A job that comes back before its timer is due (its lease ran out after a tick was recorded
    // but before the job was answered) is held until then: a timer never fires early.
    const waitMs = doc.data.dueAtMs - lookup.nowMs();
    if (waitMs > 0) {
      await queue.fail(sweep, lease, { error: NOT_DUE_YET, retryAfterMs: waitMs, requeue: true }).catch(() => undefined);
      return { tenantId, timerId, outcome: 'skipped' };
    }
    // contract review #19: a firing continues the work of the actor who scheduled the timer, as
    // a worker runs a task for its requester, so that actor's revoked scopes stop it too. It
    // continues the trace the timer was scheduled in, one hop deeper in that event chain. Time,
    // not that actor, resolved the signal (`byClock`), so no one is recorded as its resolver.
    const origin = doc.data.origin;
    const fireCtx = issueContext({
      tenantId,
      ...(doc.data.createdBy !== undefined ? { actorId: doc.data.createdBy } : {}),
      ...(origin !== undefined ? { traceId: origin.traceId, eventDepth: origin.eventDepth + 1 } : {}),
    });
    const now = fireCtx.nowIso();
    const isRecurring = doc.data.intervalMs !== undefined && doc.data.intervalMs > 0;
    const nextTickCount = (doc.data.tickCount ?? 0) + 1;
    const hasMoreTicks =
      isRecurring && (doc.data.maxTicks === undefined || nextTickCount < doc.data.maxTicks);
    const nextDueAtMs = hasMoreTicks
      ? Math.max(doc.data.dueAtMs + doc.data.intervalMs!, fireCtx.nowMs() + doc.data.intervalMs!)
      : doc.data.dueAtMs;
    const updatedRecord: StoredTimer = hasMoreTicks
      ? {
          ...doc.data,
          status: 'scheduled',
          dueAtMs: nextDueAtMs,
          tickCount: nextTickCount,
          firedAt: now,
          updatedAt: now,
        }
      : {
          ...doc.data,
          status: 'fired',
          ...(isRecurring ? { tickCount: nextTickCount } : {}),
          firedAt: now,
          updatedAt: now,
        };
    const payload: SignalResolvedPayload = {
      kind: TIMER_SIGNAL_KIND,
      ref: timerId,
      ...(doc.data.taskId !== undefined ? { taskId: doc.data.taskId } : {}),
      outcome: TIMER_FIRED,
      byClock: true,
    };
    const events: EventInput[] = [
      { type: EVENT_SIGNAL_RESOLVED, source: SCHEDULER_KIT.id, traceId: fireCtx.traceId, payload },
    ];
    if (isRecurring) {
      const tickPayload: ScheduleTickPayload = {
        scheduleId: timerId,
        scheduleKey: doc.data.scheduleKey ?? timerId,
        tickCount: nextTickCount,
        dueAtMs: doc.data.dueAtMs,
        ...(doc.data.purpose !== undefined ? { purpose: doc.data.purpose } : {}),
      };
      events.push({
        type: EVENT_SCHEDULE_TICK,
        source: SCHEDULER_KIT.id,
        traceId: fireCtx.traceId,
        payload: tickPayload,
      });
    }
    await handles.storeFor(fireCtx).commit({
      writes: [
        {
          kind: 'put',
          collection: TIMERS_COLLECTION,
          id: timerId,
          data: updatedRecord as unknown as Record<string, unknown>,
          expectedVersion: doc.version,
        },
      ],
      events,
    });
    // The next tick rides on this same job, given back until it is due: one call, so the schedule
    // is never left without a job. If the call is lost, the lease runs out and the job comes back,
    // to be held until the tick is due (above).
    const answered = hasMoreTicks
      ? queue.fail(sweep, lease, {
          error: NOT_DUE_YET,
          retryAfterMs: Math.max(0, nextDueAtMs - fireCtx.nowMs()),
          requeue: true,
        })
      : queue.complete(sweep, lease);
    await answered.catch(() => undefined);
    return { tenantId, timerId, outcome: 'fired' };
  } catch (err) {
    // Cancelled in between (a CAS conflict), a store refusal, a lost lease: try again later. The
    // next attempt reads the timer again and fires it only if it is still scheduled.
    const error = err instanceof Error ? err.message : String(err);
    await queue.fail(sweep, lease, { error, retryAfterMs: isCasConflict(err) ? 0 : retryAfterMs }).catch(() => undefined);
    return { tenantId, timerId, outcome: 'retry', error };
  }
};

export function createTimersPort(rt: SchedulerRuntime): TimersPort {
  const { handles, fireBatchSize, leaseMs, issueContext, queue } = rt;
  const timers: TimersPort = {
    async fireDue(options?: FireDueOptions): Promise<FireReport> {
      // The host calls this with no context, and the lease takes due timers of every tenant: the
      // kernel issues the sweep a context of the platform's own, which acts for no tenant.
      const sweep = issueContext({ tenantId: PLATFORM_CONTEXT_TENANT });
      const leases = await queue.lease<TimerJobPayload>(sweep, TIMER_QUEUE, {
        workerId: options?.workerId ?? handles.ids.next('timer-firer'),
        limit: options?.limit ?? fireBatchSize,
        leaseMs,
        ...(options?.tenantId !== undefined ? { tenantId: options.tenantId } : {}),
      });
      const outcomes: FireOutcome[] = [];
      for (const lease of leases) outcomes.push(await fireOne(rt, sweep, lease));
      // A failed sweep costs this call nothing: the next call sweeps again.
      await reviveOrphanedTimers(rt, sweep, options?.tenantId).catch(() => undefined);
      return { leased: leases.length, outcomes };
    },
  };
  return timers;
}
