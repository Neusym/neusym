import {
  DEFAULT_JOB_PRIORITY,
  DEFAULT_MAX_JOB_ATTEMPTS,
  QUEUE_CONTRACT,
  QueueError,
  resolveJobPriority,
  type EnqueueInput,
  type FailOptions,
  type JobLease,
  type LeaseOptions,
  type ListAllJobsFilter,
  type ListJobsFilter,
  type QueueDriver,
  type QueueJob,
} from '@neusym/contract-queue';
import { STORE_PORT, type StoredDoc, type StoreSlot, type WriteOp } from '@neusym/contract-store';
import type { Clock, DriverDefinition, DriverManifest, IdGenerator } from '@neusym/sdk';
import driverJson from '../driver.json' with { type: 'json' };

export const SQLITE_QUEUE_MANIFEST: DriverManifest = driverJson as DriverManifest;

const DEFAULT_LEASE_MS = 60_000;
/** Attempts at a write that lost a race (to another worker, or to the holder's own heartbeat) before giving up. */
const MAX_CAS_ATTEMPTS = 3;
/** Closed jobs read and deleted per commit by `pruneCompleted`, so no commit holds the write lock long. */
const PRUNE_BATCH = 500;

/** The store tenant the queue keeps its documents under (jobs carry their own `tenantId`). */
export const QUEUE_STORE_TENANT = '__queue__';
/** One document per job. */
export const QUEUE_JOBS_COLLECTION = '__queue_jobs';
/**
 * One document per (tenant, queue, key) naming its open job. Closing the job leaves a tombstone
 * (`jobId: null`) instead of deleting it, so its version only rises while the key is in use.
 * `pruneCompleted` deletes a tombstone with the key's old jobs: a store@1 document created again never
 * reuses a version (review #32), so an enqueue still holding the deleted slot's version fails its
 * compare-and-set and reads the slot again.
 */
export const QUEUE_OPEN_COLLECTION = '__queue_open';
/**
 * One document per queue (its id is the queue's name) that leases counting against a per-tenant cap
 * (`maxPerTenant`) take turns on: each such lease writes it along with the job, at the version it
 * read before counting the queue's active leases, so a lease that counted before another capped lease
 * wrote fails its write (compare-and-set) and counts again.
 */
export const QUEUE_TURNS_COLLECTION = '__queue_turns';

type Job = QueueJob<unknown>;
type JobDoc = StoredDoc<Job>;
/** The key's open job, or `null` once it closed. Enqueue also takes a slot naming a closed job as free. */
interface OpenSlot {
  jobId: string | null;
}

export interface SqliteQueueOptions {
  store: StoreSlot;
  clock: Clock;
  ids: IdGenerator;
  /** Default lease length (default 60 s). */
  leaseMs?: number;
}

const openSlotId = (tenantId: string, queue: string, key: string): string => JSON.stringify([tenantId, queue, key]);

function isCasConflict(err: unknown): boolean {
  return (err as { code?: unknown } | undefined)?.code === 'CAS_CONFLICT';
}

function isOpen(job: Job): boolean {
  return job.status === 'ready' || job.status === 'leased';
}

function isLeasable(job: Job, nowMs: number): boolean {
  if (job.status === 'ready') return job.availableAtMs <= nowMs;
  return job.status === 'leased' && (job.leaseExpiresAtMs ?? 0) <= nowMs;
}

function isActivelyLeased(job: Job, nowMs: number): boolean {
  return job.status === 'leased' && (job.leaseExpiresAtMs ?? 0) > nowMs;
}

function compareIds(a: string, b: string): number {
  return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
}

function byPriorityAndAvailability(a: Job, b: Job): number {
  const pa = a.priority ?? DEFAULT_JOB_PRIORITY;
  const pb = b.priority ?? DEFAULT_JOB_PRIORITY;
  return (
    pb - pa ||
    a.availableAtMs - b.availableAtMs ||
    (a.enqueuedAt < b.enqueuedAt ? -1 : a.enqueuedAt > b.enqueuedAt ? 1 : 0) ||
    compareIds(a.id, b.id)
  );
}

function orderCandidateDocs(sorted: readonly JobDoc[], fairness: LeaseOptions['fairness']): JobDoc[] {
  if (fairness !== 'tenant_round_robin' || sorted.length <= 1) return [...sorted];
  const buckets = new Map<string, JobDoc[]>();
  for (const doc of sorted) {
    let list = buckets.get(doc.data.tenantId);
    if (!list) {
      list = [];
      buckets.set(doc.data.tenantId, list);
    }
    list.push(doc);
  }
  const out: JobDoc[] = [];
  const queues = [...buckets.values()];
  for (let round = 0; ; round++) {
    let added = false;
    for (const q of queues) {
      if (round < q.length) {
        out.push(q[round]!);
        added = true;
      }
    }
    if (!added) break;
  }
  return out;
}

function normalizeJob(job: Job): Job {
  return job.priority !== undefined ? job : { ...job, priority: DEFAULT_JOB_PRIORITY };
}

function withoutLease(job: Job): Job {
  const { leasedBy: _by, leaseExpiresAtMs: _until, ...rest } = job;
  return rest as Job;
}

/**
 * Durable `queue@1` kept in the local store's own database: jobs are store documents, and every change
 * is a compare-and-set on the job's version, so two workers (or two processes on one database file)
 * never both take, finish or fail one job.
 */
export class SqliteQueue implements QueueDriver {
  private readonly leaseMs: number;
  private readonly subscribers = new Map<string, Set<() => void>>();

  constructor(private readonly options: SqliteQueueOptions) {
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    options.store.registerCollections([
      {
        name: QUEUE_JOBS_COLLECTION,
        indexes: [
          { name: 'by_queue', fields: ['queue'] },
          { name: 'by_queue_status', fields: ['queue', 'status'] },
          { name: 'by_queue_status_priority', fields: ['queue', 'status', 'priority'] },
          // Closed jobs of every queue, for pruneCompleted
          { name: 'by_status', fields: ['status'] },
        ],
      },
      { name: QUEUE_OPEN_COLLECTION, indexes: [] },
      { name: QUEUE_TURNS_COLLECTION, indexes: [] },
    ]);
  }

  subscribe(queue: string, onAvailable: () => void): () => void {
    let set = this.subscribers.get(queue);
    if (!set) {
      set = new Set();
      this.subscribers.set(queue, set);
    }
    set.add(onAvailable);
    return () => {
      set?.delete(onAvailable);
      if (set && set.size === 0) this.subscribers.delete(queue);
    };
  }

  /**
   * Deletes done and dead jobs of every queue last updated more than `olderThanMs` ago (on the
   * injected clock, which stamps `updatedAt`), a batch at a time, with their keys' tombstones in
   * `__queue_open`, and returns how many jobs went. Open jobs, and the slots naming them, are never
   * touched.
   */
  async pruneCompleted(olderThanMs: number): Promise<number> {
    if (!Number.isFinite(olderThanMs) || olderThanMs < 0) {
      throw new Error(`pruneCompleted olderThanMs must be a non-negative number, got ${olderThanMs}.`);
    }
    const cutoffIso = new Date(this.options.clock.nowMs() - olderThanMs).toISOString();
    let removed = 0;
    for (const status of ['done', 'dead'] as const) {
      // Pages by id; deleting jobs behind the cursor does not move it
      let afterId: string | undefined;
      for (;;) {
        const page = await this.options.store.query<Job>(QUEUE_STORE_TENANT, QUEUE_JOBS_COLLECTION, {
          index: 'by_status',
          values: [status],
          limit: PRUNE_BATCH,
          ...(afterId !== undefined ? { afterId } : {}),
        });
        removed += await this.deleteClosed(page.filter((doc) => doc.data.updatedAt < cutoffIso));
        if (page.length < PRUNE_BATCH) break;
        afterId = page[page.length - 1]!.id;
      }
    }
    return removed;
  }

  /** Deletes closed jobs in one commit, or one at a time when something in the batch moved meanwhile. */
  private async deleteClosed(docs: readonly JobDoc[]): Promise<number> {
    if (docs.length === 0) return 0;
    try {
      await this.options.store.commit({ tenantId: QUEUE_STORE_TENANT, writes: await this.closedDeletes(docs) });
      return docs.length;
    } catch (err) {
      if (!isCasConflict(err)) throw err;
    }
    // A key was enqueued again, or another prune got there first
    let removed = 0;
    for (const read of docs) {
      for (let attempt = 1; attempt <= MAX_CAS_ATTEMPTS; attempt++) {
        const doc = await this.load(read.id);
        if (!doc) break;
        try {
          await this.options.store.commit({ tenantId: QUEUE_STORE_TENANT, writes: await this.closedDeletes([doc]) });
          removed++;
          break;
        } catch (err) {
          if (!isCasConflict(err)) throw err;
        }
      }
    }
    return removed;
  }

  /**
   * The deletes for closed jobs, each at the version read, and for each key's slot when it names no
   * open job (a tombstone, or one of these jobs).
   */
  private async closedDeletes(docs: readonly JobDoc[]): Promise<WriteOp[]> {
    const writes: WriteOp[] = [];
    const jobsBySlot = new Map<string, Set<string>>();
    for (const doc of docs) {
      writes.push({ kind: 'delete', collection: QUEUE_JOBS_COLLECTION, id: doc.id, expectedVersion: doc.version });
      const slotId = openSlotId(doc.data.tenantId, doc.data.queue, doc.data.key);
      jobsBySlot.set(slotId, (jobsBySlot.get(slotId) ?? new Set<string>()).add(doc.id));
    }
    for (const [slotId, jobIds] of jobsBySlot) {
      const slot = await this.options.store.get<OpenSlot>(QUEUE_STORE_TENANT, QUEUE_OPEN_COLLECTION, slotId);
      if (slot && (slot.data.jobId === null || jobIds.has(slot.data.jobId))) {
        writes.push({ kind: 'delete', collection: QUEUE_OPEN_COLLECTION, id: slotId, expectedVersion: slot.version });
      }
    }
    return writes;
  }

  private notifyQueue(queue: string): void {
    const set = this.subscribers.get(queue);
    if (!set) return;
    for (const cb of [...set]) {
      try {
        cb();
      } catch {
        // Subscriber errors never fail queue mutations.
      }
    }
  }

  async enqueue<T>(input: EnqueueInput<T>): Promise<{ job: QueueJob<T>; deduplicated: boolean }> {
    const maxAttempts = input.maxAttempts ?? DEFAULT_MAX_JOB_ATTEMPTS;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
      throw new Error(`Queue enqueue maxAttempts must be a positive integer, got ${maxAttempts}.`);
    }
    const priority = resolveJobPriority(input.priority);
    const { store, clock } = this.options;
    const slotId = openSlotId(input.tenantId, input.queue, input.key);
    const delayMs = input.delayMs ?? 0;
    for (let attempt = 1; ; attempt++) {
      const slot = await store.get<OpenSlot>(QUEUE_STORE_TENANT, QUEUE_OPEN_COLLECTION, slotId);
      if (slot?.data.jobId) {
        const open = await this.load(slot.data.jobId);
        if (open && isOpen(open.data)) return { job: normalizeJob(open.data) as QueueJob<T>, deduplicated: true };
      }
      // The key is free (no slot, a tombstone, or a job that closed): claim the slot at the version read
      const nowIso = clock.nowIso();
      const job: Job = {
        id: this.options.ids.next('job'),
        tenantId: input.tenantId,
        queue: input.queue,
        key: input.key,
        payload: (input.payload ?? null) as unknown,
        priority,
        status: 'ready',
        attempts: 0,
        maxAttempts,
        availableAtMs: clock.nowMs() + delayMs,
        epoch: 0,
        enqueuedAt: nowIso,
        updatedAt: nowIso,
      };
      try {
        await store.commit({
          tenantId: QUEUE_STORE_TENANT,
          writes: [
            { kind: 'put', collection: QUEUE_OPEN_COLLECTION, id: slotId, data: { jobId: job.id } satisfies OpenSlot, expectedVersion: slot ? slot.version : 0 },
            { kind: 'put', collection: QUEUE_JOBS_COLLECTION, id: job.id, data: job as unknown as Record<string, unknown>, expectedVersion: 0 },
          ],
        });
      } catch (err) {
        // The slot moved since it was read (another enqueue, or the job closing): read it again
        if (isCasConflict(err) && attempt < MAX_CAS_ATTEMPTS) continue;
        throw err;
      }
      if (delayMs <= 0) this.notifyQueue(input.queue);
      return { job: normalizeJob((await this.load(job.id))!.data) as QueueJob<T>, deduplicated: false };
    }
  }

  async lease<T>(queue: string, options: LeaseOptions): Promise<readonly JobLease<T>[]> {
    const { store, clock } = this.options;
    const nowMs = clock.nowMs();
    const limit = options.limit ?? 1;
    const leaseMs = options.leaseMs ?? this.leaseMs;
    const maxPerTenant =
      options.maxPerTenant !== undefined && options.maxPerTenant > 0 ? Math.floor(options.maxPerTenant) : undefined;

    const turnVersion = (): Promise<number> =>
      store.get(QUEUE_STORE_TENANT, QUEUE_TURNS_COLLECTION, queue).then((turn) => turn?.version ?? 0);
    const leases: JobLease<T>[] = [];
    // Jobs this call leased: with leaseMs 0 they look expired at once, and are not taken twice.
    const takenIds = new Set<string>();
    for (let round = 1; leases.length < limit; round++) {
      // A capped lease reads the queue's turn before it counts the active leases, and writes every
      // job it takes along with the turn at that version (see QUEUE_TURNS_COLLECTION).
      let turn = maxPerTenant !== undefined ? await turnVersion() : undefined;

      const readyDocs = await store.query<Job>(QUEUE_STORE_TENANT, QUEUE_JOBS_COLLECTION, {
        index: 'by_queue_status',
        values: [queue, 'ready'],
      });
      const leasedDocs = await store.query<Job>(QUEUE_STORE_TENANT, QUEUE_JOBS_COLLECTION, {
        index: 'by_queue_status',
        values: [queue, 'leased'],
      });

      const activeByTenant = new Map<string, number>();
      if (maxPerTenant !== undefined) {
        for (const doc of leasedDocs) {
          if (isActivelyLeased(doc.data, nowMs)) {
            activeByTenant.set(doc.data.tenantId, (activeByTenant.get(doc.data.tenantId) ?? 0) + 1);
          }
        }
      }

      const sortedCandidates = [...readyDocs, ...leasedDocs]
        .filter((doc) => (options.tenantId === undefined || doc.data.tenantId === options.tenantId) && isLeasable(doc.data, nowMs))
        .sort((a, b) => byPriorityAndAvailability(a.data, b.data));
      const candidates = orderCandidateDocs(sortedCandidates, options.fairness);

      let recount = false;
      for (const doc of candidates) {
        if (leases.length >= limit) break;
        if (takenIds.has(doc.id)) continue;
        const job = normalizeJob(doc.data);
        try {
          if (job.status === 'leased' && job.attempts >= job.maxAttempts) {
            await this.closeJob(doc, { ...withoutLease(job), status: 'dead', lastError: `lease expired after attempt ${job.attempts}` });
            continue;
          }
          if (maxPerTenant !== undefined) {
            const heldCount = activeByTenant.get(job.tenantId) ?? 0;
            if (heldCount >= maxPerTenant) continue;
          }
          const leased: Job = {
            ...job,
            status: 'leased',
            attempts: job.attempts + 1,
            epoch: job.epoch + 1,
            leasedBy: options.workerId,
            leaseExpiresAtMs: nowMs + leaseMs,
            updatedAt: clock.nowIso(),
          };
          await this.write(doc, leased, turn !== undefined ? { queue, version: turn } : undefined);
          if (turn !== undefined) turn += 1;
          if (maxPerTenant !== undefined && leaseMs > 0) {
            activeByTenant.set(job.tenantId, (activeByTenant.get(job.tenantId) ?? 0) + 1);
          }
          takenIds.add(job.id);
          leases.push(this.leaseOf<T>(leased));
        } catch (err) {
          // Another worker took or closed this job first: try the next one
          if (!isCasConflict(err)) throw err;
          // Or another capped lease wrote since the counts were read: count again
          if (turn !== undefined && (await turnVersion()) !== turn) {
            recount = true;
            break;
          }
        }
      }
      // A lease that keeps losing its turn gives back what it has; the leases that won took jobs.
      if (!recount || round >= MAX_CAS_ATTEMPTS) break;
    }
    return leases;
  }

  async heartbeat<T>(lease: JobLease<T>, leaseMs?: number): Promise<JobLease<T>> {
    return this.withHeld(lease, async (doc) => {
      const renewed: Job = {
        ...normalizeJob(doc.data),
        leaseExpiresAtMs: this.options.clock.nowMs() + (leaseMs ?? this.leaseMs),
        updatedAt: this.options.clock.nowIso(),
      };
      await this.write(doc, renewed);
      return this.leaseOf<T>(renewed);
    });
  }

  async complete<T>(lease: JobLease<T>): Promise<QueueJob<T>> {
    return this.withHeld(lease, async (doc) => {
      const done: Job = { ...withoutLease(normalizeJob(doc.data)), status: 'done', updatedAt: this.options.clock.nowIso() };
      await this.closeJob(doc, done);
      return done as QueueJob<T>;
    });
  }

  async fail<T>(lease: JobLease<T>, options: FailOptions): Promise<QueueJob<T>> {
    const retryAfterMs = options.retryAfterMs ?? 0;
    const out = await this.withHeld(lease, async (doc) => {
      const job = normalizeJob(doc.data);
      const nowIso = this.options.clock.nowIso();
      const requeue = options.requeue === true;
      if (!requeue && job.attempts >= job.maxAttempts) {
        const dead: Job = { ...withoutLease(job), status: 'dead', lastError: options.error, updatedAt: nowIso };
        await this.closeJob(doc, dead);
        return dead as QueueJob<T>;
      }
      const retry: Job = {
        ...withoutLease(job),
        status: 'ready',
        lastError: options.error,
        ...(requeue ? { attempts: Math.max(0, job.attempts - 1) } : {}),
        availableAtMs: this.options.clock.nowMs() + retryAfterMs,
        updatedAt: nowIso,
      };
      await this.write(doc, retry);
      return retry as QueueJob<T>;
    });
    if (out.status === 'ready' && retryAfterMs <= 0) this.notifyQueue(out.queue);
    return out;
  }

  async getJob<T>(tenantId: string, jobId: string): Promise<QueueJob<T> | undefined> {
    const doc = await this.load(jobId);
    return doc && doc.data.tenantId === tenantId ? (normalizeJob(doc.data) as QueueJob<T>) : undefined;
  }

  async listAllJobs<T>(queue: string, filter: ListAllJobsFilter = {}): Promise<readonly QueueJob<T>[]> {
    return this.listJobs<T>(queue, filter.status !== undefined ? { status: filter.status } : {});
  }

  async listJobs<T>(queue: string, filter: ListJobsFilter = {}): Promise<readonly QueueJob<T>[]> {
    // O(1) hot path for checking a single tenant's open job (e.g. resilience:run-lease on every step).
    if (
      filter.tenantId !== undefined &&
      filter.key !== undefined &&
      (filter.status === 'ready' || filter.status === 'leased')
    ) {
      const slot = await this.options.store.get<OpenSlot>(
        QUEUE_STORE_TENANT,
        QUEUE_OPEN_COLLECTION,
        openSlotId(filter.tenantId, queue, filter.key)
      );
      if (!slot?.data.jobId) return [];
      const doc = await this.load(slot.data.jobId);
      if (!doc || doc.data.status !== filter.status) return [];
      return [normalizeJob(doc.data) as QueueJob<T>];
    }
    const docs = await this.options.store.query<Job>(QUEUE_STORE_TENANT, QUEUE_JOBS_COLLECTION, {
      index: 'by_queue',
      values: [queue],
    });
    return docs
      .map((d) => normalizeJob(d.data))
      .filter(
        (j) =>
          (filter.tenantId === undefined || j.tenantId === filter.tenantId) &&
          (filter.status === undefined || j.status === filter.status) &&
          (filter.key === undefined || j.key === filter.key)
      )
      .sort(
        (a, b) =>
          (a.enqueuedAt < b.enqueuedAt ? -1 : a.enqueuedAt > b.enqueuedAt ? 1 : 0) || compareIds(a.id, b.id)
      ) as QueueJob<T>[];
  }

  private load(jobId: string): Promise<JobDoc | undefined> {
    return this.options.store.get<Job>(QUEUE_STORE_TENANT, QUEUE_JOBS_COLLECTION, jobId);
  }

  private async withHeld<T, R>(lease: JobLease<T>, body: (doc: JobDoc) => Promise<R>): Promise<R> {
    for (let attempt = 1; ; attempt++) {
      const doc = await this.load(lease.job.id);
      if (!doc) throw new QueueError('JOB_NOT_FOUND', `Job "${lease.job.id}" does not exist.`, { jobId: lease.job.id });
      const lost = (): QueueError =>
        new QueueError('LEASE_LOST', `The lease on job "${doc.id}" (epoch ${lease.epoch}) is no longer held.`, {
          jobId: doc.id,
          epoch: lease.epoch,
          currentEpoch: doc.data.epoch,
          status: doc.data.status,
        });
      if (doc.data.status !== 'leased' || doc.data.epoch !== lease.epoch || doc.data.leasedBy !== lease.workerId) {
        throw lost();
      }
      try {
        return await body(doc);
      } catch (err) {
        if (!isCasConflict(err)) throw err;
        if (attempt >= MAX_CAS_ATTEMPTS) throw lost();
      }
    }
  }

  /** Writes the job at the version read; a capped lease also moves the queue's turn on from the version it read. */
  private async write(doc: JobDoc, next: Job, turn?: { queue: string; version: number }): Promise<void> {
    const writes: WriteOp[] = [
      { kind: 'put', collection: QUEUE_JOBS_COLLECTION, id: doc.id, data: next as unknown as Record<string, unknown>, expectedVersion: doc.version },
    ];
    if (turn) {
      writes.push({ kind: 'put', collection: QUEUE_TURNS_COLLECTION, id: turn.queue, data: { queue: turn.queue }, expectedVersion: turn.version });
    }
    await this.options.store.commit({ tenantId: QUEUE_STORE_TENANT, writes });
  }

  private async closeJob(doc: JobDoc, next: Job): Promise<void> {
    const slotId = openSlotId(next.tenantId, next.queue, next.key);
    const slot = await this.options.store.get<OpenSlot>(QUEUE_STORE_TENANT, QUEUE_OPEN_COLLECTION, slotId);
    const writes: WriteOp[] = [
      { kind: 'put', collection: QUEUE_JOBS_COLLECTION, id: doc.id, data: next as unknown as Record<string, unknown>, expectedVersion: doc.version },
    ];
    if (slot && slot.data.jobId === doc.id) {
      writes.push({ kind: 'put', collection: QUEUE_OPEN_COLLECTION, id: slotId, data: { jobId: null } satisfies OpenSlot, expectedVersion: slot.version });
    }
    await this.options.store.commit({ tenantId: QUEUE_STORE_TENANT, writes });
  }

  private leaseOf<T>(job: Job): JobLease<T> {
    return { job: job as QueueJob<T>, workerId: job.leasedBy!, epoch: job.epoch, expiresAtMs: job.leaseExpiresAtMs! };
  }
}

export function createSqliteQueue(options: SqliteQueueOptions): SqliteQueue {
  return new SqliteQueue(options);
}

export const sqliteQueueDriver: DriverDefinition<SqliteQueue> = {
  manifest: SQLITE_QUEUE_MANIFEST,
  contract: QUEUE_CONTRACT,
  create(env, config) {
    return new SqliteQueue({
      store: env.requireDriver<StoreSlot>(STORE_PORT),
      clock: env.clock,
      ids: env.ids,
      ...(typeof config.leaseMs === 'number' ? { leaseMs: config.leaseMs } : {}),
    });
  },
};

export default sqliteQueueDriver;
