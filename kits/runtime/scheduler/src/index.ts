import {
  PLATFORM_CONTEXT_TENANT,
  QUEUE_CONTRACT,
  QUEUE_PORT,
  type JobLease,
  type QueuePlatformKitPort,
} from '@nsym/contract-queue';
import {
  SCHEDULER_CONTRACT,
  SCHEDULER_PORT,
  TIMER_FIRED,
  TIMER_SIGNAL_KIND,
  type ListTimersFilter,
  type ScheduleTimerInput,
  type SchedulerPort,
  type TimerRecord,
} from '@nsym/contract-scheduler';
import { EVENT_SIGNAL_RESOLVED, TASKS_EVENTS, type SignalResolvedPayload } from '@nsym/contract-tasks';
import {
  TIMERS_CONTRACT,
  TIMERS_PORT,
  type FireDueOptions,
  type FireOutcome,
  type FireReport,
  type TimersPort,
} from '@nsym/contract-timers';
import { StoreError, type KitDefinition, type KitManifest, type RuntimeContext } from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const SCHEDULER_KIT: KitManifest = kitJson as KitManifest;

const TIMERS_COLLECTION = 'timers';
/** The `queue@1` queue whose delayed jobs make timers fire (one job per timer, keyed by its id). */
export const TIMER_QUEUE = 'timers';

/** Where a timer was scheduled, so its firing continues that trace one hop deeper in the event chain. */
interface TimerOrigin {
  readonly traceId: string;
  readonly eventDepth: number;
}

/** A timer as stored: the record kits see, plus where it was scheduled (never handed out). */
type StoredTimer = TimerRecord & { readonly origin?: TimerOrigin };

interface TimerJobPayload {
  readonly timerId: string;
}

const isCasConflict = (err: unknown): boolean => err instanceof StoreError && err.code === 'CAS_CONFLICT';

function codedError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

/** The record without the scheduler's own bookkeeping. */
function publicTimer(stored: StoredTimer): TimerRecord {
  const { origin: _origin, ...timer } = stored;
  return timer;
}

/**
 * Durable one-shot timers on `queue@1`. A timer is a record in the tenant's own collection plus a
 * delayed job on the `timers` queue. The host's `timers@1` `fireDue` leases the due jobs of every
 * tenant and fires each timer in its own tenant (this kit's `contextIssuer` grant): the record turns
 * `fired` in the same commit as its `signal.resolved`, so a timer fires once however often its job is
 * retried, and a cancelled timer's job finds nothing to fire.
 */
export const schedulerKit: KitDefinition = {
  manifest: SCHEDULER_KIT,
  contracts: {
    ports: [SCHEDULER_CONTRACT, TIMERS_CONTRACT, QUEUE_CONTRACT],
    events: TASKS_EVENTS,
  },
  create(handles, config) {
    const fireBatchSize = config.fireBatchSize as number;
    const leaseMs = config.leaseMs as number;
    const maxAttempts = config.maxAttempts as number;
    const retryAfterMs = config.retryAfterMs as number;
    const issueContext = handles.issueContext;
    if (!issueContext) {
      throw new Error('scheduler fires timers under contexts it issues: grant it "contextIssuer" in workspace.json "grants".');
    }
    // review #2: context-first and tenant-bound; `lease`, `complete` and `fail` cross tenants and are
    // there for this kit only because it holds `contextIssuer`.
    const queue = handles.requirePort<QueuePlatformKitPort>(QUEUE_PORT);

    /** Puts the timer's job on the queue. Idempotent: the queue keeps one open job per timer id. */
    const ensureJob = async (ctx: RuntimeContext, timer: TimerRecord): Promise<void> => {
      await queue.enqueue<TimerJobPayload>(ctx, {
        tenantId: timer.tenantId,
        queue: TIMER_QUEUE,
        key: timer.id,
        payload: { timerId: timer.id },
        delayMs: Math.max(0, timer.dueAtMs - ctx.nowMs()),
        maxAttempts,
      });
    };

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

        const store = handles.storeFor(ctx);
        const id = input.id ?? handles.ids.next('tmr');
        const existing = await store.get<StoredTimer>(TIMERS_COLLECTION, id);
        if (existing) {
          // A timer stored before its job was enqueued (an enqueue that failed) gets its job now.
          if (existing.data.status === 'scheduled') await ensureJob(ctx, existing.data);
          return publicTimer(existing.data);
        }

        const now = ctx.nowIso();
        const timer: StoredTimer = {
          id,
          tenantId: ctx.tenantId,
          status: 'scheduled',
          dueAtMs,
          ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
          ...(input.purpose !== undefined ? { purpose: input.purpose } : {}),
          ...(ctx.actorId !== undefined ? { createdBy: ctx.actorId } : {}),
          createdAt: now,
          updatedAt: now,
          origin: { traceId: ctx.traceId, eventDepth: ctx.eventDepth ?? 0 },
        };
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
          // Another caller scheduled the same id first: its timer stands.
          if (!isCasConflict(err)) throw err;
          const raced = await store.get<StoredTimer>(TIMERS_COLLECTION, id);
          if (!raced) throw err;
          return publicTimer(raced.data);
        }
        // The record comes first, so a job never fires a timer that was not stored.
        await ensureJob(ctx, timer);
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

    /**
     * Fires one leased timer in its own tenant: the record turns `fired` and its `signal.resolved` is
     * committed with that change, then the job is done. A timer that is no longer scheduled (cancelled,
     * fired by an earlier attempt, gone) is let go. The job is answered under `sweep`, the context
     * its lease was taken with.
     */
    const fireOne = async (sweep: RuntimeContext, lease: JobLease<TimerJobPayload>): Promise<FireOutcome> => {
      const tenantId = lease.job.tenantId;
      const timerId = typeof lease.job.payload?.timerId === 'string' ? lease.job.payload.timerId : lease.job.key;
      try {
        const lookup = issueContext({ tenantId });
        const doc = await handles.storeFor(lookup).get<StoredTimer>(TIMERS_COLLECTION, timerId);
        if (!doc || doc.data.status !== 'scheduled') {
          await queue.complete(sweep, lease);
          return { tenantId, timerId, outcome: 'skipped' };
        }
        // A firing is the clock, not a person: it acts for no actor, continues the trace the timer
        // was scheduled in, and sits one hop deeper in that event chain.
        const origin = doc.data.origin;
        const fireCtx = issueContext({
          tenantId,
          ...(origin !== undefined ? { traceId: origin.traceId, eventDepth: origin.eventDepth + 1 } : {}),
        });
        const now = fireCtx.nowIso();
        const fired: StoredTimer = { ...doc.data, status: 'fired', firedAt: now, updatedAt: now };
        const payload: SignalResolvedPayload = {
          kind: TIMER_SIGNAL_KIND,
          ref: timerId,
          ...(doc.data.taskId !== undefined ? { taskId: doc.data.taskId } : {}),
          outcome: TIMER_FIRED,
        };
        await handles.storeFor(fireCtx).commit({
          writes: [
            {
              kind: 'put',
              collection: TIMERS_COLLECTION,
              id: timerId,
              data: fired as unknown as Record<string, unknown>,
              expectedVersion: doc.version,
            },
          ],
          events: [{ type: EVENT_SIGNAL_RESOLVED, source: SCHEDULER_KIT.id, traceId: fireCtx.traceId, payload }],
        });
        await queue.complete(sweep, lease).catch(() => undefined);
        return { tenantId, timerId, outcome: 'fired' };
      } catch (err) {
        // Cancelled in between (a CAS conflict), a store refusal, a lost lease: try again later. The
        // next attempt reads the timer again and fires it only if it is still scheduled.
        const error = err instanceof Error ? err.message : String(err);
        await queue.fail(sweep, lease, { error, retryAfterMs: isCasConflict(err) ? 0 : retryAfterMs }).catch(() => undefined);
        return { tenantId, timerId, outcome: 'retry', error };
      }
    };

    const timers: TimersPort = {
      async fireDue(options?: FireDueOptions): Promise<FireReport> {
        // The host calls this with no context, and the lease takes due timers of every tenant: the
        // kernel issues the sweep a context of the platform's own, which acts for no tenant.
        const sweep = issueContext({ tenantId: PLATFORM_CONTEXT_TENANT });
        const leases = await queue.lease<TimerJobPayload>(sweep, TIMER_QUEUE, {
          workerId: options?.workerId ?? handles.ids.next('timer-firer'),
          limit: options?.limit ?? fireBatchSize,
          leaseMs,
        });
        const outcomes: FireOutcome[] = [];
        for (const lease of leases) outcomes.push(await fireOne(sweep, lease));
        return { leased: leases.length, outcomes };
      },
    };

    return {
      ports: { [SCHEDULER_PORT]: scheduler, [TIMERS_PORT]: timers },
    };
  },
};

export function createSchedulerKit(): KitDefinition {
  return schedulerKit;
}

export default schedulerKit;
