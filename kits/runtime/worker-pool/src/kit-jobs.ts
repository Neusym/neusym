import {
  CODE_JOB_HANDLE_RELEASED,
  CODE_JOB_INPUT_INVALID,
  CODE_JOB_KIND_INVALID,
  CODE_JOB_KIND_NOT_OWNED,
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
import { sha256Hex, stableHash, type RuntimeContext, type TenantStoreView, type WriteOp } from '@neusym/sdk';
import { newestDeathFirst, settledIn } from './abandoned.js';
import {
  DEFER_BIND_GRACE_MS,
  JOB_BEHIND_RUNNING_DELAY_MS,
  MAX_BACKOFF_DOUBLINGS,
  MAX_DEAD_JOBS_PER_SWEEP,
  MAX_DEFER_TRIES,
  REQUEUE_MARKER,
  WORKER_KIT_JOBS_COLLECTION,
} from './constants.js';
import { isCasConflict, isLeaseLost, messageOf } from './helpers.js';
import { redact } from './job-runner.js';
import type { RegisteredJobKind, StoredKitJob, StoredKitSlots, WorkerPoolRuntime } from './types.js';

const codedError = (code: string, message: string): Error => Object.assign(new Error(message), { code });

/** Whether `queue` holds deferred kit jobs (`jobs:<kind>`) rather than tasks. */
export const isJobQueue = (queue: string): boolean => queue.startsWith(JOB_QUEUE_PREFIX);

/** A job's record, under the fresh key the job was put on the queue with. */
const recordDocId = (queueKey: string): string => `kitjob:${queueKey}`;
/** The open jobs of one kit key: at most two, one that may run and one that waits behind it. */
const slotsDocId = (kind: string, key: string): string => `kitslots:${sha256Hex(`${kind}\n${key}`)}`;

type OpenJob = { readonly queueKey: string; readonly jobId?: string; readonly status: 'ready' | 'leased' };

/**
 * Whether the job a record stands for is still open, read from the record and from the queue's state
 * of the job it is bound to (a forger can put jobs on the queue, never change ours). A record not yet
 * bound is a defer in progress: it counts as waiting while fresh, and as gone after the grace.
 */
const openJobOf = async (
  rt: WorkerPoolRuntime,
  ctx: RuntimeContext,
  store: TenantStoreView,
  queueKey: string
): Promise<OpenJob | undefined> => {
  const record = (await store.get<StoredKitJob>(WORKER_KIT_JOBS_COLLECTION, recordDocId(queueKey)))?.data;
  if (record === undefined) return undefined;
  if (record.jobId === undefined) {
    return ctx.nowMs() - record.createdAtMs < DEFER_BIND_GRACE_MS ? { queueKey, status: 'ready' } : undefined;
  }
  const job = await rt.queue.getJob(ctx, ctx.tenantId, record.jobId);
  return job !== undefined && (job.status === 'ready' || job.status === 'leased')
    ? { queueKey, jobId: job.id, status: job.status }
    : undefined;
};

/**
 * Takes a finished or dead job off its key: drops its record and its queue key from the key's open
 * jobs (the slots document goes once empty). Best effort: what is left behind is read as gone later.
 */
const forgetJob = async (store: TenantStoreView, record: StoredKitJob): Promise<void> => {
  const slotsId = slotsDocId(record.kind, record.key);
  for (let attempt = 0; attempt < MAX_DEFER_TRIES; attempt++) {
    try {
      const writes: WriteOp[] = [];
      const recordDoc = await store.get<StoredKitJob>(WORKER_KIT_JOBS_COLLECTION, recordDocId(record.queueKey));
      if (recordDoc) {
        writes.push({ kind: 'delete', collection: WORKER_KIT_JOBS_COLLECTION, id: recordDoc.id, expectedVersion: recordDoc.version });
      }
      const slots = await store.get<StoredKitSlots>(WORKER_KIT_JOBS_COLLECTION, slotsId);
      if (slots?.data.queueKeys.includes(record.queueKey)) {
        const queueKeys = slots.data.queueKeys.filter((k) => k !== record.queueKey);
        writes.push(
          queueKeys.length > 0
            ? {
                kind: 'put',
                collection: WORKER_KIT_JOBS_COLLECTION,
                id: slotsId,
                data: { ...slots.data, queueKeys } as unknown as Record<string, unknown>,
                expectedVersion: slots.version,
              }
            : { kind: 'delete', collection: WORKER_KIT_JOBS_COLLECTION, id: slotsId, expectedVersion: slots.version }
        );
      }
      if (writes.length > 0) await store.commit({ writes });
      return;
    } catch (err) {
      if (!isCasConflict(err)) return;
    }
  }
};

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
    throw codedError(CODE_JOB_HANDLE_RELEASED, `Job kind "${entry.kind}" was released; it defers nothing.`);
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
  // origin and every call below read the same fields.
  const snap: RuntimeContext = { ...ctx };
  const origin = originOf(snap);
  const store = rt.handles.storeFor(snap);
  const slotsId = slotsDocId(entry.kind, key);
  for (let attempt = 0; attempt < MAX_DEFER_TRIES; attempt++) {
    // Which job this defer joins comes from worker-pool's own records: the queue deduplicates per
    // key, and any kit bound to queue@1 can put a job under any key, so a job someone else queued
    // must never stand in for ours. Each job goes on the queue under a fresh key of its own.
    const slots = await store.get<StoredKitSlots>(WORKER_KIT_JOBS_COLLECTION, slotsId);
    const open: OpenJob[] = [];
    for (const queueKey of slots?.data.queueKeys ?? []) {
      const job = await openJobOf(rt, snap, store, queueKey);
      if (job) open.push(job);
    }
    // A job of the key that has not started yet runs after this change, and so sees it.
    const waiting = open.find((j) => j.status === 'ready') ?? (open.length >= 2 ? open[open.length - 1] : undefined);
    if (waiting) return { jobId: waiting.jobId ?? waiting.queueKey, deduplicated: true };

    const queueKey = snap.nextId('kjob');
    const record: StoredKitJob = {
      id: recordDocId(queueKey),
      tenantId: snap.tenantId,
      queue: entry.queue,
      queueKey,
      kind: entry.kind,
      key,
      payload,
      origin,
      createdAt: snap.nowIso(),
      createdAtMs: snap.nowMs(),
    };
    const claimed: StoredKitSlots = {
      id: slotsId,
      tenantId: snap.tenantId,
      kind: entry.kind,
      key,
      queueKeys: [...open.map((j) => j.queueKey), queueKey],
    };
    try {
      // The record and the key's slot are written before the job is queued, so no job of ours is
      // leased without its record, and a defer of the same key racing this one sees it (CAS).
      await store.commit({
        writes: [
          { kind: 'put', collection: WORKER_KIT_JOBS_COLLECTION, id: record.id, data: record as unknown as Record<string, unknown>, expectedVersion: 0 },
          {
            kind: 'put',
            collection: WORKER_KIT_JOBS_COLLECTION,
            id: slotsId,
            data: claimed as unknown as Record<string, unknown>,
            expectedVersion: slots?.version ?? 0,
          },
        ],
      });
    } catch (err) {
      if (isCasConflict(err)) continue;
      throw err;
    }
    const queuePayload: KitJobPayload = { kind: entry.kind, key };
    const enq = await rt.queue.enqueue<KitJobPayload>(snap, {
      tenantId: snap.tenantId,
      queue: entry.queue,
      key: queueKey,
      payload: queuePayload,
      maxAttempts: rt.jobMaxAttempts,
    });
    if (enq.deduplicated) {
      // Someone queued a job under this fresh key first: it is not ours, and it never runs with this
      // record. Give the key up and take another.
      await forgetJob(store, record);
      continue;
    }
    // Bind the record to the job the queue made: only that job runs with it.
    const written = await store.get<StoredKitJob>(WORKER_KIT_JOBS_COLLECTION, record.id);
    if (written && written.data.jobId === undefined) {
      await store.commit({
        writes: [
          {
            kind: 'put',
            collection: WORKER_KIT_JOBS_COLLECTION,
            id: record.id,
            data: { ...written.data, jobId: enq.job.id } as unknown as Record<string, unknown>,
            expectedVersion: written.version,
          },
        ],
      });
    }
    return { jobId: enq.job.id, deduplicated: false };
  }
  throw codedError('JOB_DEFER_CONFLICT', `Deferring a job of "${entry.kind}" kept meeting other writes; the caller retries.`);
};

/** Who a registration belongs to, for messages: the kit, or the host. */
const ownerName = (owner: string | undefined): string => (owner === undefined ? 'the host' : `kit "${owner}"`);

/**
 * The registration a token names, for the kit calling (`caller`, from the kernel): the kind's latest
 * registration in this process, which must be the caller's own. The host (no caller) owns what it
 * registered, and nothing a kit did. Whether it was released is `deferJob`'s to say.
 */
const ownedEntryOf = (rt: WorkerPoolRuntime, token: unknown, caller: string | undefined): RegisteredJobKind => {
  const kind: unknown = token !== null && typeof token === 'object' ? (token as { kind?: unknown }).kind : undefined;
  const entry = typeof kind === 'string' ? rt.jobRegistrations.get(kind) : undefined;
  if (entry === undefined) {
    throw codedError(CODE_JOB_TOKEN_INVALID, 'Jobs are deferred with the token registerRunner returned for a kind registered in this process.');
  }
  if (entry.owner !== caller) {
    throw codedError(
      CODE_JOB_KIND_NOT_OWNED,
      `Job kind "${entry.kind}" belongs to ${ownerName(entry.owner)}; ${ownerName(caller)} cannot defer into it or release it.`
    );
  }
  return entry;
};

/**
 * `jobs@1`. Kits reach it through the kernel's facade of this port, which checks and pins the context
 * `defer` takes first (cause, event depth, clock and ids come from the kernel's record of it) and names
 * the kit calling (`handles.callerKitId()`): a kind belongs to the kit that registered it, and the
 * token only names the kind, so a kit in a worker isolate, which holds a copy of it, defers as well.
 */
export function createJobsPort(rt: WorkerPoolRuntime): JobsPort {
  return {
    registerRunner<T>(kind: string, runner: JobRunner<T>): JobToken<T> {
      // Read when the call starts: the kit the kernel names, or none for the host's own call.
      const caller = rt.handles.callerKitId();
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
      // A kit registers under its own id only: the kind's prefix names the kit whose jobs they are.
      if (caller !== undefined && kind.slice(0, kind.indexOf('/')) !== caller) {
        throw codedError(CODE_JOB_KIND_NOT_OWNED, `Kit "${caller}" registers job kinds under its own id ("${caller}/<name>"), not "${kind}".`);
      }
      const queue = jobQueueFor(kind);
      if (rt.jobKinds.has(queue)) {
        // Another registration would take over the kind's jobs, and with them their origins' actors.
        throw codedError(CODE_JOB_KIND_TAKEN, `Job kind "${kind}" is already registered.`);
      }
      const entry: RegisteredJobKind = {
        kind,
        queue,
        runner: runner as JobRunner<unknown>,
        ...(caller !== undefined ? { owner: caller } : {}),
        released: false,
      };
      rt.jobKinds.set(queue, entry);
      rt.jobRegistrations.set(kind, entry);
      return Object.freeze({ kind });
    },

    defer<T>(ctx: RuntimeContext, token: JobToken<T>, input: DeferJobInput<T>): Promise<DeferJobResult> {
      // The caller is read before anything is awaited, while the kernel's frame for this call is current.
      return deferJob(rt, ownedEntryOf(rt, token, rt.handles.callerKitId()), ctx, input);
    },

    release(token: JobToken): void {
      const entry = ownedEntryOf(rt, token, rt.handles.callerKitId());
      if (entry.released) return;
      entry.released = true;
      if (rt.jobKinds.get(entry.queue) === entry) rt.jobKinds.delete(entry.queue);
    },
  };
}

/** Releases every kind and closes registration, for the kit's `stop()`. */
export const stopJobs = (rt: WorkerPoolRuntime): void => {
  rt.stopped = true;
  rt.jobRegistrationClosed = true;
  for (const entry of rt.jobKinds.values()) entry.released = true;
  rt.jobKinds.clear();
};

/** The queues of the kinds registered in this process. */
export const registeredJobQueues = (rt: WorkerPoolRuntime): string[] =>
  [...rt.jobKinds.values()].filter((e) => !e.released).map((e) => e.queue);

/** Runs one leased kit job with its kind's runner; never throws (every way it can end is an outcome). */
export const runKitJob = async (
  rt: WorkerPoolRuntime,
  sweep: RuntimeContext,
  lease: JobLease<KitJobPayload>
): Promise<JobOutcome> => {
  const { leaseMs, queue } = rt;
  const job = lease.job;
  const entry = rt.jobKinds.get(job.queue);
  // From the queue until the record is read: shown in the outcome only.
  let key = typeof job.payload?.key === 'string' ? job.payload.key : '';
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
  let record: StoredKitJob | undefined;
  /** Gives the job back without counting an attempt: it waits, it did not fail. */
  const giveBack = async (why: string, retryAfterMs: number): Promise<JobOutcome> => {
    await stopHeartbeat();
    await queue.fail(sweep, held, { error: `${REQUEUE_MARKER}${why}`, retryAfterMs, requeue: true });
    return { ...base(), outcome: 'requeued' };
  };
  try {
    if (entry === undefined || entry.released) {
      // Released after the lease was taken: the kind's jobs wait for a process that has its runner.
      return await giveBack('no runner for this kind in this process', rt.jobRetryAfterMs);
    }
    lookup = rt.issueContext({ tenantId: job.tenantId });
    store = rt.handles.storeFor(lookup);
    const recordDoc = await store.get<StoredKitJob>(WORKER_KIT_JOBS_COLLECTION, recordDocId(job.key));
    const found = recordDoc?.data;
    if (
      !recordDoc ||
      !found ||
      found.queue !== job.queue ||
      found.tenantId !== job.tenantId ||
      (found.jobId !== undefined && found.jobId !== job.id)
    ) {
      // Not deferred through jobs@1 (put on the queue some other way, or under a key a defer had
      // claimed): there is nothing it may run with, now or later. Done without running.
      await stopHeartbeat();
      await queue.complete(sweep, held);
      return { ...base(), outcome: 'skipped', error: 'JOB_RECORD_MISSING' };
    }
    if (found.jobId === undefined) {
      // Its defer has not bound the record to it yet: back for a moment. A defer that died before
      // binding leaves the record unbound; after the grace, the job is ours to bind.
      if (lookup.nowMs() - found.createdAtMs < DEFER_BIND_GRACE_MS) {
        return await giveBack('its defer is still recording it', JOB_BEHIND_RUNNING_DELAY_MS);
      }
      await store.commit({
        writes: [
          {
            kind: 'put',
            collection: WORKER_KIT_JOBS_COLLECTION,
            id: recordDoc.id,
            data: { ...found, jobId: job.id } as unknown as Record<string, unknown>,
            expectedVersion: recordDoc.version,
          },
        ],
      });
    }
    record = found;
    key = found.key;
    // A job never runs beside another job of its key: the one behind waits for the one running, so
    // it sees every change made while that one ran.
    const slots = await store.get<StoredKitSlots>(WORKER_KIT_JOBS_COLLECTION, slotsDocId(found.kind, found.key));
    for (const other of slots?.data.queueKeys ?? []) {
      if (other === job.key) continue;
      if ((await openJobOf(rt, lookup, store, other))?.status === 'leased') {
        return await giveBack('the other job of its key is running', JOB_BEHIND_RUNNING_DELAY_MS);
      }
    }
    const ctx = contextForJob(rt, job.tenantId, found.origin);
    await rt.handles.withSpan(
      ctx,
      `job ${entry.kind}`,
      (span) =>
        entry.runner(span.ctx, {
          kind: entry.kind,
          key: found.key,
          payload: found.payload,
          jobId: job.id,
          attempt: job.attempts,
          maxAttempts: job.maxAttempts,
        }),
      { kind: entry.kind, attempt: job.attempts }
    );
    await stopHeartbeat();
    await queue.complete(sweep, held);
    await forgetJob(store, found);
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
      if (store && record) await forgetJob(store, record);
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
        const doc = await store.get<StoredKitJob>(WORKER_KIT_JOBS_COLLECTION, recordDocId(job.key));
        if (doc && doc.data.jobId === job.id) {
          await forgetJob(store, doc.data);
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
