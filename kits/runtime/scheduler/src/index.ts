import {
  PLATFORM_CONTEXT_TENANT,
  QUEUE_CONTRACT,
  QUEUE_PORT,
  type JobLease,
  type QueuePlatformKitPort,
} from '@nsym/contract-queue';
import {
  EVENT_SCHEDULE_TICK,
  SCHEDULER_CONTRACT,
  SCHEDULER_EVENTS,
  SCHEDULER_PORT,
  SCHEDULER_WAIT_TOOL,
  TIMER_FIRED,
  TIMER_SIGNAL_KIND,
  type ListTimersFilter,
  type ScheduleTickPayload,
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
import { TOOLS_CONTRACT, TOOLS_PORT, type ToolsPort } from '@nsym/contract-tools';
import { StoreError, type EventInput, type KitDefinition, type KitManifest, type RuntimeContext } from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const SCHEDULER_KIT: KitManifest = kitJson as KitManifest;

const TIMERS_COLLECTION = 'timers';
/** The `queue@1` queue whose delayed jobs make timers fire (one job per timer, keyed by its id). */
export const TIMER_QUEUE = 'timers';

/**
 * The id of the timer one `scheduler.wait` call parks on: one per run and model call, so the call
 * invoked again after the task woke finds its own timer fired instead of starting another wait.
 * Run ids are platform-issued and hold no ":", so a model's call id cannot reach another run's timer.
 */
function waitTimerId(runId: string, callId: string): string {
  return `wait:${runId}:${callId}`;
}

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
    ports: [SCHEDULER_CONTRACT, TIMERS_CONTRACT, QUEUE_CONTRACT, TOOLS_CONTRACT],
    events: [...TASKS_EVENTS, ...SCHEDULER_EVENTS],
  },
  create(handles, config) {
    const fireBatchSize = config.fireBatchSize as number;
    const leaseMs = config.leaseMs as number;
    const maxAttempts = config.maxAttempts as number;
    const retryAfterMs = config.retryAfterMs as number;
    const waitTool = config.waitTool as boolean;
    const maxWaitSeconds = config.maxWaitSeconds as number;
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

        const store = handles.storeFor(ctx);
        const id = input.id ?? handles.ids.next('tmr');
        const existing = await store.get<StoredTimer>(TIMERS_COLLECTION, id);
        if (existing) {
          // A timer stored before its job was enqueued (an enqueue that failed) gets its job now.
          if (existing.data.status === 'scheduled') await ensureJob(ctx, existing.data);
          return publicTimer(existing.data);
        }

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
        await queue.complete(sweep, lease).catch(() => undefined);
        if (hasMoreTicks) {
          await ensureJob(fireCtx, updatedRecord).catch(() => undefined);
        }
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
          ...(options?.tenantId !== undefined ? { tenantId: options.tenantId } : {}),
        });
        const outcomes: FireOutcome[] = [];
        for (const lease of leases) outcomes.push(await fireOne(sweep, lease));
        return { leased: leases.length, outcomes };
      },
    };

    /**
     * `scheduler.wait` (config `waitTool`): an agent pauses its own run, to check something again
     * later. The call parks the run on a timer the way a commit parks on its approval; when the timer
     * fires the task wakes, the harness invokes the call again, and it answers `elapsed`. It is a
     * `read`: it changes nothing another run or person sees, and the paused task still spends under
     * its budget (Z10) and stops for the kill switch when it wakes.
     */
    const registerWaitTool = (): void => {
      const tools = handles.getPort<ToolsPort>(TOOLS_PORT);
      if (!tools || tools.getTool(SCHEDULER_WAIT_TOOL)) return;
      tools.registerTool({
        name: SCHEDULER_WAIT_TOOL,
        description: 'Pause this task for a number of seconds, then continue (for example, to check something again later).',
        effect: 'read',
        inputSchema: {
          type: 'object',
          required: ['seconds'],
          additionalProperties: false,
          properties: {
            seconds: { type: 'integer', minimum: 1, maximum: maxWaitSeconds },
          },
        },
        async execute(args, env) {
          const ctx = env.ctx;
          if ((ctx.mode ?? 'live') !== 'live') {
            return { untrusted: false, data: { status: 'skipped', reason: 'Waiting is skipped outside live mode.' } };
          }
          if (ctx.taskId === undefined || ctx.runId === undefined || env.callId === undefined) {
            return {
              untrusted: false,
              data: {
                status: 'denied',
                code: 'TASK_RUN_REQUIRED',
                reason: `${SCHEDULER_WAIT_TOOL} pauses a task's run, so it is called from a model's turn in one.`,
              },
            };
          }
          const timerId = waitTimerId(ctx.runId, env.callId);
          const earlier = await scheduler.getTimer(ctx, timerId);
          if (earlier !== undefined && earlier.status !== 'scheduled') {
            return {
              untrusted: false,
              data: {
                status: earlier.status === 'fired' ? 'elapsed' : earlier.status,
                timerId,
                ...(earlier.firedAt !== undefined ? { elapsedAt: earlier.firedAt } : {}),
              },
            };
          }
          // Scheduling an id that exists returns that timer, so a call invoked again before it fired
          // parks on the same one.
          const timer = await scheduler.scheduleTimer(ctx, {
            id: timerId,
            delayMs: (args.seconds as number) * 1000,
            taskId: ctx.taskId,
            purpose: 'agent-wait',
          });
          return {
            untrusted: false,
            data: { status: 'waiting', timerId, dueAt: new Date(timer.dueAtMs).toISOString() },
            wait: { kind: TIMER_SIGNAL_KIND, ref: timer.id },
          };
        },
      });
    };

    return {
      ports: { [SCHEDULER_PORT]: scheduler, [TIMERS_PORT]: timers },
      ...(waitTool ? { start: registerWaitTool } : {}),
    };
  },
};

export function createSchedulerKit(): KitDefinition {
  return schedulerKit;
}

export default schedulerKit;
