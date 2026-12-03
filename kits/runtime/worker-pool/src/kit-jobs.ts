import {
  CODE_JOB_HANDLE_RELEASED,
  CODE_JOB_INPUT_INVALID,
  CODE_JOB_KIND_INVALID,
  CODE_JOB_KIND_TAKEN,
  CODE_JOB_REGISTRATION_CLOSED,
  CODE_JOB_TOKEN_INVALID,
  JOB_KIND_PATTERN,
  JOB_QUEUE_PREFIX,
  MAX_JOB_KEY_CHARS,
  MAX_JOB_PAYLOAD_BYTES,
  jobQueueFor,
  type DeferJobInput,
  type DeferJobResult,
  type JobOrigin,
  type JobRunner,
  type JobsPort,
  type JobToken,
  type KitJobPayload,
} from '@neusym/contract-jobs';
import type { JobLease, QueueJob } from '@neusym/contract-queue';
import type { JobOutcome } from '@neusym/contract-workers';
import { stableHash, type RuntimeContext, type StoredDoc, type TenantStoreView } from '@neusym/sdk';
import { newestDeathFirst, settledIn } from './abandoned.js';
import {
  JOB_BEHIND_RUNNING_DELAY_MS,
  MAX_BACKOFF_DOUBLINGS,
  MAX_DEAD_JOBS_PER_SWEEP,
  REQUEUE_MARKER,
  WORKER_KIT_JOBS_COLLECTION,
} from './constants.js';
import { isLeaseLost, messageOf } from './helpers.js';
import { redact } from './job-runner.js';
import type { RegisteredJobKind, StoredKitJob, WorkerPoolRuntime } from './types.js';

const codedError = (code: string, message: string): Error => Object.assign(new Error(message), { code });

/** Whether `queue` holds deferred kit jobs (`jobs:<kind>`) rather than tasks. */
export const isJobQueue = (queue: string): boolean => queue.startsWith(JOB_QUEUE_PREFIX);

/**
 * The queue key of one of a job key's two slots. A defer goes to slot 0 unless slot 0's job is
 * running, and then to slot 1; a job never runs while the other slot's job does. So a key has at most
 * two open jobs, and a change made while one runs is picked up by the one waiting behind it.
 */
const slotKey = (slot: 0 | 1, key: string): string => `${slot}:${key}`;
const otherSlotKey = (queueKey: string): string => `${queueKey.startsWith('0:') ? '1' : '0'}:${queueKey.slice(2)}`;

const kitJobDocId = (jobId: string): string => `kitjob:${jobId}`;

/**
 * The origin a job's runner continues, read from `ctx`: the copy the kernel's facade of this port
 * checked and pinned before `defer` got it. Tenant, actor, capture and mode are the binding's (or
 * narrower), and cause and event depth are the kernel's own record (a copy that set them changed
 * nothing); trace and session are the caller's, as the kernel leaves them. Anything that could not
 * have come from the kernel is still refused.
 */
const originOf = (ctx: RuntimeContext): JobOrigin => {
  if (typeof ctx.traceId !== 'string' || ctx.traceId.length === 0) {
    throw codedError(CODE_JOB_INPUT_INVALID, 'A job is deferred under a context with a trace id.');
  }
  const depth = ctx.eventDepth ?? 0;
  if (!Number.isInteger(depth) || depth < 0) {
    throw codedError(CODE_JOB_INPUT_INVALID, `A job is deferred under a context with a valid event depth, got ${String(depth)}.`);
  }
  return {
    traceId: ctx.traceId,
    depth,
    mode: ctx.mode ?? 'live',
    ...(ctx.actorId !== undefined ? { actorId: ctx.actorId } : {}),
    ...(ctx.causationId !== undefined ? { causationId: ctx.causationId } : {}),
    ...(ctx.sessionId !== undefined ? { sessionId: ctx.sessionId } : {}),
    ...(ctx.capture !== undefined ? { capture: ctx.capture } : {}),
  };
};

/** The context a job runs under: issued from its origin, for its own tenant, never wider. */
const contextForJob = (rt: WorkerPoolRuntime, tenantId: string, origin: JobOrigin): RuntimeContext =>
  rt.issueContext({
    tenantId,
    traceId: origin.traceId,
    eventDepth: origin.depth,
    mode: origin.mode,
    ...(origin.actorId !== undefined ? { actorId: origin.actorId } : {}),
    ...(origin.causationId !== undefined ? { causationId: origin.causationId } : {}),
    ...(origin.sessionId !== undefined ? { sessionId: origin.sessionId } : {}),
    ...(origin.capture !== undefined ? { capture: origin.capture } : {}),
  });

/** Wait before a failed job runs again: `jobRetryAfterMs`, doubling per attempt up to the ceiling, with jitter. */
export const jobRetryDelay = (rt: WorkerPoolRuntime, job: QueueJob): number => {
  const n = Math.max(1, job.attempts);
  const base = Math.min(rt.jobMaxRetryAfterMs, rt.jobRetryAfterMs * 2 ** Math.min(n - 1, MAX_BACKOFF_DOUBLINGS));
  const jitter = parseInt(stableHash([job.id, n]).slice(0, 8), 16) / 0xffffffff;
  return Math.round(base / 2 + jitter * (base / 2));
};

const deferJob = async (
  rt: WorkerPoolRuntime,
  entry: RegisteredJobKind,
  ctx: RuntimeContext,
  input: DeferJobInput
): Promise<DeferJobResult> => {
  if (entry.released || rt.stopped) {
    throw codedError(CODE_JOB_HANDLE_RELEASED, `The job token of "${entry.kind}" was released; it defers nothing.`);
  }
  const key: unknown = input?.key;
  if (typeof key !== 'string' || key.length === 0 || key.length > MAX_JOB_KEY_CHARS) {
    throw codedError(CODE_JOB_INPUT_INVALID, `A job key is a string of 1 to ${MAX_JOB_KEY_CHARS} characters.`);
  }
  let json: string | undefined;
  try {
    json = JSON.stringify(input.payload);
  } catch {
    json = undefined;
  }
  if (json === undefined) throw codedError(CODE_JOB_INPUT_INVALID, 'A job payload is a JSON value.');
  if (new TextEncoder().encode(json).length > MAX_JOB_PAYLOAD_BYTES) {
    throw codedError(CODE_JOB_INPUT_INVALID, `A job payload is at most ${MAX_JOB_PAYLOAD_BYTES} bytes as JSON.`);
  }
  const payload: unknown = JSON.parse(json);
  // `ctx` is the checked, pinned copy the kernel's facade handed in. It is copied once more, so the
  // origin and the enqueue below read the same fields.
  const snap: RuntimeContext = { ...ctx };
  const origin = originOf(snap);
  const queuePayload: KitJobPayload = { kind: entry.kind, key };
  const enqueue = (slot: 0 | 1) =>
    rt.queue.enqueue<KitJobPayload>(snap, {
      tenantId: snap.tenantId,
      queue: entry.queue,
      key: slotKey(slot, key),
      payload: queuePayload,
      maxAttempts: rt.jobMaxAttempts,
    });
  let enq = await enqueue(0);
  if (enq.deduplicated && enq.job.status === 'leased') enq = await enqueue(1);
  if (!enq.deduplicated) {
    // The job runs only with what is recorded here, where no other kit can write: a job put on the
    // queue some other way has no record, and is never run.
    const record: StoredKitJob = {
      id: kitJobDocId(enq.job.id),
      tenantId: snap.tenantId,
      jobId: enq.job.id,
      queue: entry.queue,
      kind: entry.kind,
      key,
      payload,
      origin,
      createdAt: snap.nowIso(),
    };
    await rt.handles.storeFor(snap).commit({
      writes: [
        {
          kind: 'put',
          collection: WORKER_KIT_JOBS_COLLECTION,
          id: record.id,
          data: record as unknown as Record<string, unknown>,
          expectedVersion: 0,
        },
      ],
    });
  }
  return { jobId: enq.job.id, deduplicated: enq.deduplicated };
};

/** The registration a token stands for: only the token object `registerRunner` returned is one. */
const entryOf = (rt: WorkerPoolRuntime, token: unknown): RegisteredJobKind => {
  const entry = token !== null && typeof token === 'object' ? rt.jobTokens.get(token) : undefined;
  if (entry === undefined) {
    throw codedError(CODE_JOB_TOKEN_INVALID, 'Jobs are deferred with the token registerRunner returned, and only with it.');
  }
  return entry;
};

/**
 * `jobs@1`. Kits reach it through the kernel's facade of this port, which checks and pins the context
 * `defer` takes first (cause, event depth, clock and ids come from the kernel's record of it) and
 * passes the token through as is, so the token object stays the capability `registerRunner` handed out.
 */
export function createJobsPort(rt: WorkerPoolRuntime): JobsPort {
  return {
    registerRunner<T>(kind: string, runner: JobRunner<T>): JobToken<T> {
      if (rt.jobRegistrationClosed || rt.stopped) {
        throw codedError(
          CODE_JOB_REGISTRATION_CLOSED,
          `Job runners are registered while the workspace starts; "${String(kind)}" came after the worker pool began running work.`
        );
      }
      if (typeof kind !== 'string' || !JOB_KIND_PATTERN.test(kind)) {
        throw codedError(CODE_JOB_KIND_INVALID, `Job kind ${JSON.stringify(kind)} is not "<kit id>/<name>".`);
      }
      if (typeof runner !== 'function') {
        throw codedError(CODE_JOB_KIND_INVALID, `Job kind "${kind}" needs a runner function.`);
      }
      const queue = jobQueueFor(kind);
      if (rt.jobKinds.has(queue)) {
        // Another registration would take over the kind's jobs, and with them their origins' actors.
        throw codedError(CODE_JOB_KIND_TAKEN, `Job kind "${kind}" is already registered.`);
      }
      const entry: RegisteredJobKind = { kind, queue, runner: runner as JobRunner<unknown>, released: false };
      rt.jobKinds.set(queue, entry);
      const token: JobToken<T> = Object.freeze({ kind });
      rt.jobTokens.set(token, entry);
      return token;
    },

    defer<T>(ctx: RuntimeContext, token: JobToken<T>, input: DeferJobInput<T>): Promise<DeferJobResult> {
      return deferJob(rt, entryOf(rt, token), ctx, input);
    },

    release(token: JobToken): void {
      const entry = entryOf(rt, token);
      if (entry.released) return;
      entry.released = true;
      if (rt.jobKinds.get(entry.queue) === entry) rt.jobKinds.delete(entry.queue);
    },
  };
}

/** Releases every token and closes registration, for the kit's `stop()`. */
export const stopJobs = (rt: WorkerPoolRuntime): void => {
  rt.stopped = true;
  rt.jobRegistrationClosed = true;
  for (const entry of rt.jobKinds.values()) entry.released = true;
  rt.jobKinds.clear();
};

/** The queues of the kinds registered in this process. */
export const registeredJobQueues = (rt: WorkerPoolRuntime): string[] =>
  [...rt.jobKinds.values()].filter((e) => !e.released).map((e) => e.queue);

const forget = async (store: TenantStoreView, doc: StoredDoc<StoredKitJob>): Promise<void> => {
  try {
    await store.commit({
      writes: [{ kind: 'delete', collection: WORKER_KIT_JOBS_COLLECTION, id: doc.id, expectedVersion: doc.version }],
    });
  } catch {
    // A record left behind is removed when its dead job is swept, or is never read again.
  }
};

/** Runs one leased kit job with its kind's runner; never throws (every way it can end is an outcome). */
export const runKitJob = async (
  rt: WorkerPoolRuntime,
  sweep: RuntimeContext,
  lease: JobLease<KitJobPayload>
): Promise<JobOutcome> => {
  const { leaseMs, queue } = rt;
  const job = lease.job;
  const entry = rt.jobKinds.get(job.queue);
  let key = typeof job.payload?.key === 'string' ? job.payload.key : job.key.slice(2);
  const base = () => ({
    tenantId: job.tenantId,
    kind: job.queue.slice(JOB_QUEUE_PREFIX.length),
    key,
    jobId: job.id,
    attempt: job.attempts,
  });
  const lastAttempt = job.attempts >= job.maxAttempts;
  let held = lease;
  let heartbeatStopped = false;
  let heartbeatInFlight: Promise<void> | undefined;
  const heartbeat = setInterval(() => {
    if (heartbeatStopped || heartbeatInFlight) return;
    heartbeatInFlight = queue
      .heartbeat(sweep, held, leaseMs)
      .then(
        (renewed) => {
          held = renewed;
        },
        () => undefined
      )
      .finally(() => {
        heartbeatInFlight = undefined;
      });
  }, Math.max(1, Math.floor(leaseMs / 3)));
  heartbeat.unref?.();
  const stopHeartbeat = async (): Promise<void> => {
    if (heartbeatStopped) return;
    heartbeatStopped = true;
    clearInterval(heartbeat);
    await heartbeatInFlight;
  };

  let lookup: RuntimeContext | undefined;
  let store: TenantStoreView | undefined;
  let doc: StoredDoc<StoredKitJob> | undefined;
  try {
    if (entry === undefined || entry.released) {
      // Released after the lease was taken: the kind's jobs wait for a process that has its runner.
      await stopHeartbeat();
      await queue.fail(sweep, held, {
        error: `${REQUEUE_MARKER}no runner for this kind in this process`,
        retryAfterMs: rt.jobRetryAfterMs,
        requeue: true,
      });
      return { ...base(), outcome: 'requeued' };
    }
    lookup = rt.issueContext({ tenantId: job.tenantId });
    store = rt.handles.storeFor(lookup);
    doc = await store.get<StoredKitJob>(WORKER_KIT_JOBS_COLLECTION, kitJobDocId(job.id));
    const record = doc?.data;
    if (!record || record.jobId !== job.id || record.queue !== job.queue || record.tenantId !== job.tenantId) {
      doc = undefined;
      throw codedError('JOB_RECORD_MISSING', `Job "${job.id}" has no jobs@1 record: it was not deferred through jobs@1, and is not run.`);
    }
    key = record.key;
    const running = await queue.listJobs(lookup, job.queue, { key: otherSlotKey(job.key), status: 'leased' });
    if (running.length > 0) {
      await stopHeartbeat();
      await queue.fail(sweep, held, {
        error: `${REQUEUE_MARKER}the other job of its key is running`,
        retryAfterMs: JOB_BEHIND_RUNNING_DELAY_MS,
        requeue: true,
      });
      return { ...base(), outcome: 'requeued' };
    }
    const ctx = contextForJob(rt, job.tenantId, record.origin);
    await rt.handles.withSpan(
      ctx,
      `job ${entry.kind}`,
      (span) =>
        entry.runner(span.ctx, {
          kind: entry.kind,
          key: record.key,
          payload: record.payload,
          jobId: job.id,
          attempt: job.attempts,
          maxAttempts: job.maxAttempts,
        }),
      { kind: entry.kind, attempt: job.attempts }
    );
    await stopHeartbeat();
    await queue.complete(sweep, held);
    if (doc) await forget(store, doc);
    return { ...base(), outcome: 'done' };
  } catch (err) {
    await stopHeartbeat();
    if (isLeaseLost(err)) return { ...base(), outcome: 'lease_lost' };
    const error = redact(rt, lookup ?? sweep, messageOf(err));
    try {
      await queue.fail(sweep, held, { error, retryAfterMs: jobRetryDelay(rt, job) });
    } catch (failErr) {
      if (isLeaseLost(failErr)) return { ...base(), outcome: 'lease_lost' };
    }
    if (lastAttempt) {
      if (store && doc) await forget(store, doc);
      return { ...base(), outcome: 'gave_up', error };
    }
    return { ...base(), outcome: 'retry', error };
  } finally {
    clearInterval(heartbeat);
  }
};

/**
 * Reports, once, the kit jobs that died without a worker answering them (one crashed, or stalled past
 * its lease, on the last attempt), and removes their records. A job whose runner reported it dead
 * already left no record, so it is not reported twice. Each dead job is looked into once per process,
 * at most `MAX_DEAD_JOBS_PER_SWEEP` per kind and call, newest death first.
 */
export const settleDeadKitJobs = async (
  rt: WorkerPoolRuntime,
  sweep: RuntimeContext,
  tenantId?: string
): Promise<JobOutcome[]> => {
  const out: JobOutcome[] = [];
  for (const entry of [...rt.jobKinds.values()]) {
    const allDead = await rt.queue.listAllJobs<KitJobPayload>(sweep, entry.queue, { status: 'dead' });
    const settledIds = settledIn(rt, entry.queue, allDead);
    const dead = allDead
      .filter((job) => !settledIds.has(job.id) && (tenantId === undefined || job.tenantId === tenantId))
      .sort(newestDeathFirst)
      .slice(0, MAX_DEAD_JOBS_PER_SWEEP);
    for (const job of dead) {
      try {
        const store = rt.handles.storeFor(rt.issueContext({ tenantId: job.tenantId }));
        const doc = await store.get<StoredKitJob>(WORKER_KIT_JOBS_COLLECTION, kitJobDocId(job.id));
        if (doc && doc.data.jobId === job.id) {
          await store.commit({
            writes: [{ kind: 'delete', collection: WORKER_KIT_JOBS_COLLECTION, id: doc.id, expectedVersion: doc.version }],
          });
          out.push({
            tenantId: job.tenantId,
            kind: entry.kind,
            key: doc.data.key,
            jobId: job.id,
            attempt: job.attempts,
            outcome: 'gave_up',
            ...(job.lastError !== undefined ? { error: job.lastError } : {}),
          });
        }
        settledIds.add(job.id);
      } catch {
        // Looked at again on the next call.
      }
    }
  }
  return out;
};
