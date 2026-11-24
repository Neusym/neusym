import {
  DEFAULT_MAX_JOB_ATTEMPTS,
  QUEUE_CONTRACT,
  QueueError,
  type EnqueueInput,
  type FailOptions,
  type JobLease,
  type LeaseOptions,
  type ListAllJobsFilter,
  type ListJobsFilter,
  type QueueEngine,
  type QueueJob,
} from '@nsym/contract-queue';
import type { Clock, EngineDefinition, EngineManifest, IdGenerator } from '@nsym/sdk';
import engineJson from '../engine.json' with { type: 'json' };

export const MEMORY_QUEUE_MANIFEST: EngineManifest = engineJson as EngineManifest;

const DEFAULT_LEASE_MS = 60_000;

export interface MemoryQueueOptions {
  clock: Clock;
  ids: IdGenerator;
  /** Default lease length (default 60 s). */
  leaseMs?: number;
}

type Job = QueueJob<unknown>;

const openKey = (tenantId: string, queue: string, key: string): string => `${tenantId}\0${queue}\0${key}`;

/** Due for a lease: ready and available, or leased with the lease run out. */
function isLeasable(job: Job, nowMs: number): boolean {
  if (job.status === 'ready') return job.availableAtMs <= nowMs;
  return job.status === 'leased' && (job.leaseExpiresAtMs ?? 0) <= nowMs;
}

/**
 * In-memory `queue@1` for tests and single-process runs: the same leases, epochs and attempt rules
 * as the durable engines, kept in this process only.
 */
export class MemoryQueue implements QueueEngine {
  /** Every job, in enqueue order. */
  private readonly jobs: Job[] = [];
  private readonly open = new Map<string, Job>();
  private readonly leaseMs: number;

  constructor(private readonly options: MemoryQueueOptions) {
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  }

  async enqueue<T>(input: EnqueueInput<T>): Promise<{ job: QueueJob<T>; deduplicated: boolean }> {
    const maxAttempts = input.maxAttempts ?? DEFAULT_MAX_JOB_ATTEMPTS;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
      throw new Error(`Queue enqueue maxAttempts must be a positive integer, got ${maxAttempts}.`);
    }
    const existing = this.open.get(openKey(input.tenantId, input.queue, input.key));
    if (existing) return { job: structuredClone(existing) as QueueJob<T>, deduplicated: true };
    const nowIso = this.options.clock.nowIso();
    const job: Job = {
      id: this.options.ids.next('job'),
      tenantId: input.tenantId,
      queue: input.queue,
      key: input.key,
      payload: JSON.parse(JSON.stringify(input.payload ?? null)) as unknown,
      status: 'ready',
      attempts: 0,
      maxAttempts: input.maxAttempts ?? DEFAULT_MAX_JOB_ATTEMPTS,
      availableAtMs: this.options.clock.nowMs() + (input.delayMs ?? 0),
      epoch: 0,
      enqueuedAt: nowIso,
      updatedAt: nowIso,
    };
    this.jobs.push(job);
    this.open.set(openKey(job.tenantId, job.queue, job.key), job);
    return { job: structuredClone(job) as QueueJob<T>, deduplicated: false };
  }

  async lease<T>(queue: string, options: LeaseOptions): Promise<readonly JobLease<T>[]> {
    const nowMs = this.options.clock.nowMs();
    const limit = options.limit ?? 1;
    const leaseMs = options.leaseMs ?? this.leaseMs;
    const due = this.jobs
      .filter(
        (j) =>
          j.queue === queue &&
          (options.tenantId === undefined || j.tenantId === options.tenantId) &&
          isLeasable(j, nowMs)
      )
      .sort((a, b) => a.availableAtMs - b.availableAtMs);
    const leases: JobLease<T>[] = [];
    for (const job of due) {
      if (leases.length >= limit) break;
      if (job.status === 'leased' && job.attempts >= job.maxAttempts) {
        // review #34: a dead job holds no lease, as in queue-sqlite.
        this.replace(job, {
          status: 'dead',
          lastError: `lease expired after attempt ${job.attempts}`,
          leasedBy: undefined,
          leaseExpiresAtMs: undefined,
        });
        continue;
      }
      const leased = this.replace(job, {
        status: 'leased',
        attempts: job.attempts + 1,
        epoch: job.epoch + 1,
        leasedBy: options.workerId,
        leaseExpiresAtMs: nowMs + leaseMs,
      });
      leases.push(this.leaseOf<T>(leased));
    }
    return leases;
  }

  async heartbeat<T>(lease: JobLease<T>, leaseMs?: number): Promise<JobLease<T>> {
    const job = this.held(lease);
    const renewed = this.replace(job, { leaseExpiresAtMs: this.options.clock.nowMs() + (leaseMs ?? this.leaseMs) });
    return this.leaseOf<T>(renewed);
  }

  async complete<T>(lease: JobLease<T>): Promise<QueueJob<T>> {
    const job = this.held(lease);
    return structuredClone(this.replace(job, { status: 'done', leasedBy: undefined, leaseExpiresAtMs: undefined })) as QueueJob<T>;
  }

  async fail<T>(lease: JobLease<T>, options: FailOptions): Promise<QueueJob<T>> {
    const job = this.held(lease);
    const requeue = options.requeue === true;
    const dead = !requeue && job.attempts >= job.maxAttempts;
    const next = this.replace(job, {
      status: dead ? 'dead' : 'ready',
      lastError: options.error,
      ...(requeue ? { attempts: Math.max(0, job.attempts - 1) } : {}),
      leasedBy: undefined,
      leaseExpiresAtMs: undefined,
      ...(dead ? {} : { availableAtMs: this.options.clock.nowMs() + (options.retryAfterMs ?? 0) }),
    });
    return structuredClone(next) as QueueJob<T>;
  }

  async getJob<T>(tenantId: string, jobId: string): Promise<QueueJob<T> | undefined> {
    const job = this.jobs.find((j) => j.id === jobId && j.tenantId === tenantId);
    return job ? (structuredClone(job) as QueueJob<T>) : undefined;
  }

  async listAllJobs<T>(queue: string, filter: ListAllJobsFilter = {}): Promise<readonly QueueJob<T>[]> {
    return this.listJobs<T>(queue, filter.status !== undefined ? { status: filter.status } : {});
  }

  async listJobs<T>(queue: string, filter: ListJobsFilter = {}): Promise<readonly QueueJob<T>[]> {
    return this.jobs
      .filter(
        (j) =>
          j.queue === queue &&
          (filter.tenantId === undefined || j.tenantId === filter.tenantId) &&
          (filter.status === undefined || j.status === filter.status) &&
          (filter.key === undefined || j.key === filter.key)
      )
      .map((j) => structuredClone(j) as QueueJob<T>);
  }

  /** The job the lease is for, if the lease still holds it. */
  private held(lease: JobLease<unknown>): Job {
    const job = this.jobs.find((j) => j.id === lease.job.id);
    if (!job) throw new QueueError('JOB_NOT_FOUND', `Job "${lease.job.id}" does not exist.`, { jobId: lease.job.id });
    if (job.status !== 'leased' || job.epoch !== lease.epoch || job.leasedBy !== lease.workerId) {
      throw new QueueError('LEASE_LOST', `The lease on job "${job.id}" (epoch ${lease.epoch}) is no longer held.`, {
        jobId: job.id,
        epoch: lease.epoch,
        currentEpoch: job.epoch,
        status: job.status,
      });
    }
    return job;
  }

  /** Swaps in an updated copy of `job`, keeping the open-key index in step. */
  private replace(job: Job, patch: Partial<Job>): Job {
    const next: Job = { ...job, ...patch, updatedAt: this.options.clock.nowIso() };
    for (const key of Object.keys(patch) as (keyof Job)[]) {
      if (patch[key] === undefined) delete (next as Partial<Record<keyof Job, unknown>>)[key];
    }
    this.jobs[this.jobs.indexOf(job)] = next;
    const slot = openKey(next.tenantId, next.queue, next.key);
    if (next.status === 'done' || next.status === 'dead') {
      if (this.open.get(slot) === job) this.open.delete(slot);
    } else {
      this.open.set(slot, next);
    }
    return next;
  }

  private leaseOf<T>(job: Job): JobLease<T> {
    return {
      job: structuredClone(job) as QueueJob<T>,
      workerId: job.leasedBy!,
      epoch: job.epoch,
      expiresAtMs: job.leaseExpiresAtMs!,
    };
  }
}

export function createMemoryQueue(options: MemoryQueueOptions): MemoryQueue {
  return new MemoryQueue(options);
}

export const memoryQueueEngine: EngineDefinition<MemoryQueue> = {
  manifest: MEMORY_QUEUE_MANIFEST,
  contract: QUEUE_CONTRACT,
  create(env, config) {
    return new MemoryQueue({
      clock: env.clock,
      ids: env.ids,
      ...(typeof config.leaseMs === 'number' ? { leaseMs: config.leaseMs } : {}),
    });
  },
};

export default memoryQueueEngine;
