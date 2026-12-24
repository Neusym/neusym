import type { ListTimersFilter, SchedulerPort, ScheduleTimerInput, TimerRecord } from '@neusym/contract-scheduler';
import type { RuntimeContext } from '@neusym/sdk';
import { TIMERS_COLLECTION } from './constants.js';
import { codedError, isCasConflict, publicTimer } from './helpers.js';
import { ensureJob } from './jobs.js';
import type { SchedulerRuntime, StoredTimer } from './types.js';

export function createSchedulerPort(rt: SchedulerRuntime): SchedulerPort {
  const { handles } = rt;
  const scheduler: SchedulerPort = {
    async scheduleTimer(ctx: RuntimeContext, input: ScheduleTimerInput): Promise<TimerRecord> {
      const hasDue = input.dueAtMs !== undefined;
      const hasDelay = input.delayMs !== undefined;
      if (hasDue === hasDelay) {
        throw codedError('INVALID_TIMER', 'A timer needs exactly one of "dueAtMs" and "delayMs".');
      }
      const dueAtMs = hasDue ? input.dueAtMs! : ctx.nowMs() + input.delayMs!;
      if (typeof dueAtMs !== 'number' || !Number.isFinite(dueAtMs) || (hasDelay && input.delayMs! < 0)) {
        throw codedError('INVALID_TIMER', 'A timer is due at a finite time ("delayMs" may not be negative).');
      }
      if (input.id !== undefined && (typeof input.id !== 'string' || input.id.trim().length === 0)) {
        throw codedError('INVALID_TIMER', 'A timer id must be a non-empty string.');
      }
      if (
        input.intervalMs !== undefined &&
        (typeof input.intervalMs !== 'number' || !Number.isFinite(input.intervalMs) || input.intervalMs < 1)
      ) {
        throw codedError('INVALID_TIMER', 'Recurring intervalMs must be a positive finite number.');
      }
      if (
        input.maxTicks !== undefined &&
        (typeof input.maxTicks !== 'number' || !Number.isInteger(input.maxTicks) || input.maxTicks < 1)
      ) {
        throw codedError('INVALID_TIMER', 'Recurring maxTicks must be a positive integer.');
      }
      if (input.continues !== undefined && (typeof input.continues !== 'string' || input.continues.trim().length === 0)) {
        throw codedError('INVALID_TIMER', 'The timer a timer continues ("continues") must be a non-empty timer id.');
      }

      const store = handles.storeFor(ctx);
      const id = input.id ?? handles.ids.next('tmr');
      const existing = await store.get<StoredTimer>(TIMERS_COLLECTION, id);
      if (existing) {
        // A timer stored before its job was enqueued (an enqueue that failed) gets its job now.
        if (existing.data.status === 'scheduled') await ensureJob(rt, ctx, existing.data);
        return publicTimer(existing.data);
      }

      // Work that sets its next timer from the last one's firing would sit deeper in its event chain
      // each round: the timer keeps the place of the one it continues, when that is shallower.
      const followed =
        input.continues !== undefined ? await store.get<StoredTimer>(TIMERS_COLLECTION, input.continues) : undefined;
      const eventDepth = Math.min(ctx.eventDepth ?? 0, followed?.data.origin?.eventDepth ?? Infinity);
      const now = ctx.nowIso();
      const intervalMs = input.intervalMs !== undefined ? Math.floor(input.intervalMs) : undefined;
      const scheduleKey =
        intervalMs !== undefined
          ? input.scheduleKey !== undefined && input.scheduleKey.trim().length > 0
            ? input.scheduleKey.trim()
            : id
          : undefined;
      const timer: StoredTimer = {
        id,
        tenantId: ctx.tenantId,
        status: 'scheduled',
        dueAtMs,
        ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
        ...(input.purpose !== undefined ? { purpose: input.purpose } : {}),
        ...(intervalMs !== undefined ? { intervalMs, scheduleKey, tickCount: 0 } : {}),
        ...(input.maxTicks !== undefined ? { maxTicks: input.maxTicks } : {}),
        ...(ctx.actorId !== undefined ? { createdBy: ctx.actorId } : {}),
        createdAt: now,
        updatedAt: now,
        origin: { traceId: ctx.traceId, eventDepth },
      };
      // The job comes first: a refused enqueue stores nothing, and a commit that fails (or a crash
      // before it) leaves a job that finds no timer and is let go, never a stored timer with no job
      // to fire it. A job leased before the record lands is tried again (see fireOne).
      await ensureJob(rt, ctx, timer);
      try {
        await store.commit({
          writes: [
            {
              kind: 'put',
              collection: TIMERS_COLLECTION,
              id,
              data: timer as unknown as Record<string, unknown>,
              expectedVersion: 0,
            },
          ],
        });
      } catch (err) {
        // Another caller scheduled the same id first: its timer stands (and shares the job).
        if (!isCasConflict(err)) throw err;
        const raced = await store.get<StoredTimer>(TIMERS_COLLECTION, id);
        if (!raced) throw err;
        return publicTimer(raced.data);
      }
      return publicTimer(timer);
    },

    async cancelTimer(ctx: RuntimeContext, timerId: string): Promise<TimerRecord | undefined> {
      const store = handles.storeFor(ctx);
      for (let attempt = 0; attempt < 5; attempt++) {
        const existing = await store.get<StoredTimer>(TIMERS_COLLECTION, timerId);
        if (!existing) return undefined;
        if (existing.data.status !== 'scheduled') return publicTimer(existing.data);
        const now = ctx.nowIso();
        const cancelled: StoredTimer = { ...existing.data, status: 'cancelled', cancelledAt: now, updatedAt: now };
        try {
          await store.commit({
            writes: [
              {
                kind: 'put',
                collection: TIMERS_COLLECTION,
                id: timerId,
                data: cancelled as unknown as Record<string, unknown>,
                expectedVersion: existing.version,
              },
            ],
          });
          // Its job stays on the queue and finds the timer cancelled when it comes due.
          return publicTimer(cancelled);
        } catch (err) {
          // Fired (or cancelled) in between: read it again.
          if (!isCasConflict(err)) throw err;
        }
      }
      throw codedError('TIMER_BUSY', `Timer "${timerId}" kept changing while it was being cancelled.`);
    },

    async getTimer(ctx: RuntimeContext, timerId: string): Promise<TimerRecord | undefined> {
      const doc = await handles.storeFor(ctx).get<StoredTimer>(TIMERS_COLLECTION, timerId);
      return doc ? publicTimer(doc.data) : undefined;
    },

    async listTimers(ctx: RuntimeContext, filter?: ListTimersFilter): Promise<readonly TimerRecord[]> {
      const store = handles.storeFor(ctx);
      const docs =
        filter?.status !== undefined
          ? await store.query<StoredTimer>(TIMERS_COLLECTION, { index: 'by_status', values: [filter.status] })
          : filter?.taskId !== undefined
            ? await store.query<StoredTimer>(TIMERS_COLLECTION, { index: 'by_task', values: [filter.taskId] })
            : await store.query<StoredTimer>(TIMERS_COLLECTION, { index: 'by_tenant', values: [ctx.tenantId] });
      return docs
        .map((d) => d.data)
        .filter((t) => (filter?.status === undefined || t.status === filter.status) && (filter?.taskId === undefined || t.taskId === filter.taskId))
        .sort((a, b) => a.dueAtMs - b.dueAtMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map(publicTimer);
    },
  };
  return scheduler;
}
