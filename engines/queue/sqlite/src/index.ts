import {
  DEFAULT_MAX_JOB_ATTEMPTS,
  QUEUE_CONTRACT,
  QueueError,
  type EnqueueInput,
  type FailOptions,
  type JobLease,
  type LeaseOptions,
  type ListJobsFilter,
  type QueueEngine,
  type QueueJob,
} from '@nsym/contract-queue';
import { STORE_PORT, type StoredDoc, type StoreSlot, type WriteOp } from '@nsym/contract-store';
import type { Clock, EngineDefinition, EngineManifest, IdGenerator } from '@nsym/sdk';
import engineJson from '../engine.json' with { type: 'json' };

export const SQLITE_QUEUE_MANIFEST: EngineManifest = engineJson as EngineManifest;

const DEFAULT_LEASE_MS = 60_000;
/** Attempts at a write that lost a race to another worker before giving up on that job. */
const MAX_CAS_ATTEMPTS = 3;

/** The store tenant the queue keeps its documents under (jobs carry their own `tenantId`). */
export const QUEUE_STORE_TENANT = '__queue__';
/** One document per job. */
export const QUEUE_JOBS_COLLECTION = '__queue_jobs';
/** One document per open (tenant, queue, key): created only if absent, removed when the job closes. */
export const QUEUE_OPEN_COLLECTION = '__queue_open';

type Job = QueueJob<unknown>;
type JobDoc = StoredDoc<Job>;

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

function isLeasable(job: Job, nowMs: number): boolean {
  if (job.status === 'ready') return job.availableAtMs <= nowMs;
  return job.status === 'leased' && (job.leaseExpiresAtMs ?? 0) <= nowMs;
}

function byAvailability(a: Job, b: Job): number {
  return a.availableAtMs - b.availableAtMs || a.enqueuedAt.localeCompare(b.enqueuedAt) || a.id.localeCompare(b.id);
}

function withoutLease(job: Job): Job {
  const { leasedBy: _by, leaseExpiresAtMs: _until, ...rest } = job;
  return rest as Job;
}

/**
 * Durable `queue@1` kept in the local store's own database: jobs are store documents, and every change
 * is a compare-and-set on the job's version, so two workers (or two processes on one database file)
 * never both take, finish or fail one job. A key's open job is guarded by a create-only slot document
 * written in the same commit, so concurrent enqueues of one key make one job.
 */
export class SqliteQueue implements QueueEngine {
  private readonly leaseMs: number;

  constructor(private readonly options: SqliteQueueOptions) {
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    options.store.registerCollections([
      {
        name: QUEUE_JOBS_COLLECTION,
        indexes: [
          { name: 'by_queue', fields: ['queue'] },
          { name: 'by_queue_status', fields: ['queue', 'status'] },
        ],
      },
      { name: QUEUE_OPEN_COLLECTION, indexes: [] },
    ]);
  }

  async enqueue<T>(input: EnqueueInput<T>): Promise<{ job: QueueJob<T>; deduplicated: boolean }> {
    const { store, clock } = this.options;
    const slotId = openSlotId(input.tenantId, input.queue, input.key);
    for (let attempt = 1; ; attempt++) {
      const slot = await store.get<{ jobId: string }>(QUEUE_STORE_TENANT, QUEUE_OPEN_COLLECTION, slotId);
      if (slot) {
        const open = await this.load(slot.data.jobId);
        if (open && (open.data.status === 'ready' || open.data.status === 'leased')) {
          return { job: open.data as QueueJob<T>, deduplicated: true };
        }
      }
      const nowIso = clock.nowIso();
      const job: Job = {
        id: this.options.ids.next('job'),
        tenantId: input.tenantId,
        queue: input.queue,
        key: input.key,
        payload: (input.payload ?? null) as unknown,
        status: 'ready',
        attempts: 0,
        maxAttempts: input.maxAttempts ?? DEFAULT_MAX_JOB_ATTEMPTS,
        availableAtMs: clock.nowMs() + (input.delayMs ?? 0),
        epoch: 0,
        enqueuedAt: nowIso,
        updatedAt: nowIso,
      };
      try {
        await store.commit({
          tenantId: QUEUE_STORE_TENANT,
          writes: [
            { kind: 'put', collection: QUEUE_OPEN_COLLECTION, id: slotId, data: { jobId: job.id }, expectedVersion: slot ? slot.version : 0 },
            { kind: 'put', collection: QUEUE_JOBS_COLLECTION, id: job.id, data: job as unknown as Record<string, unknown>, expectedVersion: 0 },
          ],
        });
      } catch (err) {
        // Another enqueue of the same key won: answer with its job
        if (isCasConflict(err) && attempt < MAX_CAS_ATTEMPTS) continue;
        throw err;
      }
      return { job: (await this.load(job.id))!.data as QueueJob<T>, deduplicated: false };
    }
  }

  async lease<T>(queue: string, options: LeaseOptions): Promise<readonly JobLease<T>[]> {
    const { store, clock } = this.options;
    const nowMs = clock.nowMs();
    const limit = options.limit ?? 1;
    const leaseMs = options.leaseMs ?? this.leaseMs;
    const candidates = [
      ...(await store.query<Job>(QUEUE_STORE_TENANT, QUEUE_JOBS_COLLECTION, { index: 'by_queue_status', values: [queue, 'ready'] })),
      ...(await store.query<Job>(QUEUE_STORE_TENANT, QUEUE_JOBS_COLLECTION, { index: 'by_queue_status', values: [queue, 'leased'] })),
    ]
      .filter((doc) => isLeasable(doc.data, nowMs))
      .sort((a, b) => byAvailability(a.data, b.data));

    const leases: JobLease<T>[] = [];
    for (const doc of candidates) {
      if (leases.length >= limit) break;
      const job = doc.data;
      try {
        if (job.status === 'leased' && job.attempts >= job.maxAttempts) {
          await this.closeJob(doc, { ...withoutLease(job), status: 'dead', lastError: `lease expired after attempt ${job.attempts}` });
          continue;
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
        await this.write(doc, leased);
        leases.push(this.leaseOf<T>(leased));
      } catch (err) {
        // Another worker took or closed this job first: try the next one
        if (!isCasConflict(err)) throw err;
      }
    }
    return leases;
  }

  async heartbeat<T>(lease: JobLease<T>, leaseMs?: number): Promise<JobLease<T>> {
    return this.withHeld(lease, async (doc) => {
      const renewed: Job = {
        ...doc.data,
        leaseExpiresAtMs: this.options.clock.nowMs() + (leaseMs ?? this.leaseMs),
        updatedAt: this.options.clock.nowIso(),
      };
      await this.write(doc, renewed);
      return this.leaseOf<T>(renewed);
    });
  }

  async complete<T>(lease: JobLease<T>): Promise<QueueJob<T>> {
    return this.withHeld(lease, async (doc) => {
      const done: Job = { ...withoutLease(doc.data), status: 'done', updatedAt: this.options.clock.nowIso() };
      await this.closeJob(doc, done);
      return done as QueueJob<T>;
    });
  }

  async fail<T>(lease: JobLease<T>, options: FailOptions): Promise<QueueJob<T>> {
    return this.withHeld(lease, async (doc) => {
      const job = doc.data;
      const nowIso = this.options.clock.nowIso();
      if (job.attempts >= job.maxAttempts) {
        const dead: Job = { ...withoutLease(job), status: 'dead', lastError: options.error, updatedAt: nowIso };
        await this.closeJob(doc, dead);
        return dead as QueueJob<T>;
      }
      const retry: Job = {
        ...withoutLease(job),
        status: 'ready',
        lastError: options.error,
        availableAtMs: this.options.clock.nowMs() + (options.retryAfterMs ?? 0),
        updatedAt: nowIso,
      };
      await this.write(doc, retry);
      return retry as QueueJob<T>;
    });
  }

  async getJob<T>(tenantId: string, jobId: string): Promise<QueueJob<T> | undefined> {
    const doc = await this.load(jobId);
    return doc && doc.data.tenantId === tenantId ? (doc.data as QueueJob<T>) : undefined;
  }

  async listJobs<T>(queue: string, filter: ListJobsFilter = {}): Promise<readonly QueueJob<T>[]> {
    const docs = await this.options.store.query<Job>(QUEUE_STORE_TENANT, QUEUE_JOBS_COLLECTION, {
      index: 'by_queue',
      values: [queue],
    });
    return docs
      .map((d) => d.data)
      .filter(
        (j) => (filter.tenantId === undefined || j.tenantId === filter.tenantId) && (filter.status === undefined || j.status === filter.status)
      )
      .sort((a, b) => a.enqueuedAt.localeCompare(b.enqueuedAt) || a.id.localeCompare(b.id)) as QueueJob<T>[];
  }

  private load(jobId: string): Promise<JobDoc | undefined> {
    return this.options.store.get<Job>(QUEUE_STORE_TENANT, QUEUE_JOBS_COLLECTION, jobId);
  }

  /** Runs `body` on the job while the lease still holds it; `LEASE_LOST` otherwise (also when a race was lost). */
  private async withHeld<T, R>(lease: JobLease<T>, body: (doc: JobDoc) => Promise<R>): Promise<R> {
    const doc = await this.load(lease.job.id);
    if (!doc) throw new QueueError('JOB_NOT_FOUND', `Job "${lease.job.id}" does not exist.`, { jobId: lease.job.id });
    const lost = (): QueueError =>
      new QueueError('LEASE_LOST', `The lease on job "${doc.id}" (epoch ${lease.epoch}) is no longer held.`, {
        jobId: doc.id,
        epoch: lease.epoch,
        currentEpoch: doc.data.epoch,
        status: doc.data.status,
      });
    if (doc.data.status !== 'leased' || doc.data.epoch !== lease.epoch) throw lost();
    try {
      return await body(doc);
    } catch (err) {
      if (isCasConflict(err)) throw lost();
      throw err;
    }
  }

  private async write(doc: JobDoc, next: Job): Promise<void> {
    await this.options.store.commit({
      tenantId: QUEUE_STORE_TENANT,
      writes: [{ kind: 'put', collection: QUEUE_JOBS_COLLECTION, id: doc.id, data: next as unknown as Record<string, unknown>, expectedVersion: doc.version }],
    });
  }

  /** Writes a job's final state and frees its key, in one commit. */
  private async closeJob(doc: JobDoc, next: Job): Promise<void> {
    const slotId = openSlotId(next.tenantId, next.queue, next.key);
    const slot = await this.options.store.get<{ jobId: string }>(QUEUE_STORE_TENANT, QUEUE_OPEN_COLLECTION, slotId);
    const writes: WriteOp[] = [
      { kind: 'put', collection: QUEUE_JOBS_COLLECTION, id: doc.id, data: next as unknown as Record<string, unknown>, expectedVersion: doc.version },
    ];
    if (slot && slot.data.jobId === doc.id) {
      writes.push({ kind: 'delete', collection: QUEUE_OPEN_COLLECTION, id: slotId, expectedVersion: slot.version });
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

export const sqliteQueueEngine: EngineDefinition<SqliteQueue> = {
  manifest: SQLITE_QUEUE_MANIFEST,
  contract: QUEUE_CONTRACT,
  create(env, config) {
    return new SqliteQueue({
      store: env.requireEngine<StoreSlot>(STORE_PORT),
      clock: env.clock,
      ids: env.ids,
      ...(typeof config.leaseMs === 'number' ? { leaseMs: config.leaseMs } : {}),
    });
  },
};

export default sqliteQueueEngine;
