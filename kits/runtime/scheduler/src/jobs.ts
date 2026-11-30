import type { QueueJob } from '@neusym/contract-queue';
import type { TimerRecord } from '@neusym/contract-scheduler';
import type { RuntimeContext } from '@neusym/sdk';
import {
  MAX_DEAD_TIMER_JOBS_PER_SWEEP,
  MAX_REVIVE_WAIT_MS,
  MAX_TIMER_REVIVALS,
  MIN_REVIVE_BASE_MS,
  TIMER_QUEUE,
  TIMERS_COLLECTION,
} from './constants.js';
import type { SchedulerRuntime, StoredTimer, TimerJobPayload } from './types.js';

/**
 * Puts the timer's job on the queue, not leased before the timer is due (nor before `minDelayMs`).
 * Idempotent: the queue keeps one open job per timer id.
 */
export const ensureJob = async (rt: SchedulerRuntime, ctx: RuntimeContext, timer: TimerRecord, minDelayMs = 0): Promise<void> => {
  const { maxAttempts, queue } = rt;
  await queue.enqueue<TimerJobPayload>(ctx, {
    tenantId: timer.tenantId,
    queue: TIMER_QUEUE,
    key: timer.id,
    payload: { timerId: timer.id },
    delayMs: Math.max(minDelayMs, timer.dueAtMs - ctx.nowMs()),
    maxAttempts,
  });
};

const openKey = (job: QueueJob): string => `${job.tenantId}\u0000${job.key}`;

/**
 * Gives a timer whose job died (it used up `maxAttempts`, or its firer kept dying with it) a new job,
 * so a scheduled timer is never left with nothing to fire it. The wait doubles with each death since
 * the timer last fired (from `retryAfterMs`, at least a second, up to an hour); after
 * `MAX_TIMER_REVIVALS` deaths in a row the timer is left scheduled, as it is when a schedule call
 * names its id again. A dead job whose timer is gone (its schedule call failed after the job was
 * queued) or no longer scheduled is let go. Each dead job is looked at once per process (the memory
 * is trimmed to the queue's dead listing), at most `MAX_DEAD_TIMER_JOBS_PER_SWEEP` per call, newest
 * death first; one whose lookup throws is looked at again on the next call.
 */
export const reviveOrphanedTimers = async (rt: SchedulerRuntime, sweep: RuntimeContext, tenantId?: string): Promise<void> => {
  const { handles, issueContext, queue, retryAfterMs, settledDeadJobs } = rt;
  const dead = await queue.listAllJobs<TimerJobPayload>(sweep, TIMER_QUEUE, { status: 'dead' });
  if (settledDeadJobs.size > 0) {
    const listed = new Set(dead.map((job) => job.id));
    for (const id of settledDeadJobs) if (!listed.has(id)) settledDeadJobs.delete(id);
  }
  const pending = dead
    .filter((job) => !settledDeadJobs.has(job.id) && (tenantId === undefined || job.tenantId === tenantId))
    .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
    .slice(0, MAX_DEAD_TIMER_JOBS_PER_SWEEP);
  if (pending.length === 0) return;
  // When each timer's jobs died (a dead job never changes again, so `updatedAt` is its death).
  const deathsByTimer = new Map<string, number[]>();
  for (const job of dead) {
    const deaths = deathsByTimer.get(openKey(job)) ?? [];
    deaths.push(Date.parse(job.updatedAt) || 0);
    deathsByTimer.set(openKey(job), deaths);
  }
  for (const job of pending) {
    try {
      const timerId = typeof job.payload?.timerId === 'string' ? job.payload.timerId : job.key;
      const lookup = issueContext({ tenantId: job.tenantId });
      const doc = await handles.storeFor(lookup).get<StoredTimer>(TIMERS_COLLECTION, timerId);
      if (doc && doc.data.status === 'scheduled') {
        const since = Date.parse(doc.data.firedAt ?? doc.data.createdAt) || 0;
        const inARow = (deathsByTimer.get(openKey(job)) ?? []).filter((diedAtMs) => diedAtMs > since).length;
        if (inARow <= MAX_TIMER_REVIVALS) {
          const waitMs = Math.min(MAX_REVIVE_WAIT_MS, Math.max(retryAfterMs, MIN_REVIVE_BASE_MS) * 2 ** inARow);
          await ensureJob(rt, lookup, doc.data, waitMs);
        }
      }
      settledDeadJobs.add(job.id);
    } catch {
      // Looked at again on the next call.
    }
  }
};
