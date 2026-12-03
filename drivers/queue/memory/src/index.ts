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
import type { Clock, DriverDefinition, DriverManifest, IdGenerator } from '@neusym/sdk';
import driverJson from '../driver.json' with { type: 'json' };

export const MEMORY_QUEUE_MANIFEST: DriverManifest = driverJson as DriverManifest;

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

function isActivelyLeased(job: Job, nowMs: number): boolean {
  return job.status === 'leased' && (job.leaseExpiresAtMs ?? 0) > nowMs;
}

function compareDue(a: Job, b: Job): number {
  const pa = a.priority ?? DEFAULT_JOB_PRIORITY;
  const pb = b.priority ?? DEFAULT_JOB_PRIORITY;
  return (
    pb - pa ||
    a.availableAtMs - b.availableAtMs ||
    (a.enqueuedAt < b.enqueuedAt ? -1 : a.enqueuedAt > b.enqueuedAt ? 1 : 0)
  );
}

function orderCandidates(sorted: readonly Job[], fairness: LeaseOptions['fairness']): Job[] {
  if (fairness !== 'tenant_round_robin' || sorted.length <= 1) return [...sorted];
  const buckets = new Map<string, Job[]>();
  for (const job of sorted) {
    let list = buckets.get(job.tenantId);
    if (!list) {
      list = [];
      buckets.set(job.tenantId, list);
    }
    list.push(job);
  }
  const out: Job[] = [];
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

/**
 * In-memory `queue@1` for tests and single-process runs: the same leases, epochs, priority,
 * tenant fairness, and attempt rules as the durable drivers, kept in this process only.
 */
export class MemoryQueue implements QueueDriver {
  /** Every job, in enqueue order. */
  private readonly jobs: Job[] = [];
  private readonly open = new Map<string, Job>();
  private readonly subscribers = new Map<string, Set<() => void>>();
  private readonly leaseMs: number;

  constructor(private readonly options: MemoryQueueOptions) {
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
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
   * injected clock, which stamps `updatedAt`) and returns how many went. Open jobs are never touched.
   */
  async pruneCompleted(olderThanMs: number): Promise<number> {
    if (!Number.isFinite(olderThanMs) || olderThanMs < 0) {
      throw new Error(`pruneCompleted olderThanMs must be a non-negative number, got ${olderThanMs}.`);
    }
    const cutoffIso = new Date(this.options.clock.nowMs() - olderThanMs).toISOString();
    const before = this.jobs.length;
    // In place, keeping enqueue order
    let kept = 0;
    for (const job of this.jobs) {
      if ((job.status === 'done' || job.status === 'dead') && job.updatedAt < cutoffIso) continue;
      this.jobs[kept++] = job;
    }
    this.jobs.length = kept;
    return before - kept;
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
    const existing = this.open.get(openKey(input.tenantId, input.queue, input.key));
    if (existing) return { job: structuredClone(existing) as QueueJob<T>, deduplicated: true };
    const nowIso = this.options.clock.nowIso();
    const delayMs = input.delayMs ?? 0;
    const job: Job = {
      id: this.options.ids.next('job'),
      tenantId: input.tenantId,
      queue: input.queue,
      key: input.key,
      payload: JSON.parse(JSON.stringify(input.payload ?? null)) as unknown,
      priority,
      status: 'ready',
      attempts: 0,
      maxAttempts,
      availableAtMs: this.options.clock.nowMs() + delayMs,
      epoch: 0,
      enqueuedAt: nowIso,
      updatedAt: nowIso,
    };
    this.jobs.push(job);
    this.open.set(openKey(job.tenantId, job.queue, job.key), job);
    if (delayMs <= 0) this.notifyQueue(input.queue);
    return { job: structuredClone(job) as QueueJob<T>, deduplicated: false };
  }

  async lease<T>(queue: string, options: LeaseOptions): Promise<readonly JobLease<T>[]> {
    const nowMs = this.options.clock.nowMs();
    const limit = options.limit ?? 1;
    const leaseMs = options.leaseMs ?? this.leaseMs;
    const maxPerTenant =
      options.maxPerTenant !== undefined && options.maxPerTenant > 0 ? Math.floor(options.maxPerTenant) : undefined;

    const activeByTenant = new Map<string, number>();
    if (maxPerTenant !== undefined) {
      for (const j of this.jobs) {
        if (j.queue === queue && isActivelyLeased(j, nowMs)) {
          activeByTenant.set(j.tenantId, (activeByTenant.get(j.tenantId) ?? 0) + 1);
        }
      }
    }

    const sortedDue = this.jobs
      .filter(
        (j) =>
          j.queue === queue &&
          (options.tenantId === undefined || j.tenantId === options.tenantId) &&
          isLeasable(j, nowMs)
      )
      .sort(compareDue);
    const due = orderCandidates(sortedDue, options.fairness);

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
      if (maxPerTenant !== undefined) {
        const heldCount = activeByTenant.get(job.tenantId) ?? 0;
        if (heldCount >= maxPerTenant) continue;
      }
      const leased = this.replace(job, {
        status: 'leased',
        attempts: job.attempts + 1,
        epoch: job.epoch + 1,
        leasedBy: options.workerId,
        leaseExpiresAtMs: nowMs + leaseMs,
      });
      if (maxPerTenant !== undefined && leaseMs > 0) {
        activeByTenant.set(job.tenantId, (activeByTenant.get(job.tenantId) ?? 0) + 1);
      }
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
    const retryAfterMs = options.retryAfterMs ?? 0;
    const next = this.replace(job, {
      status: dead ? 'dead' : 'ready',
      lastError: options.error,
      ...(requeue ? { attempts: Math.max(0, job.attempts - 1) } : {}),
      leasedBy: undefined,
      leaseExpiresAtMs: undefined,
      ...(dead ? {} : { availableAtMs: this.options.clock.nowMs() + retryAfterMs }),
    });
    if (!dead && retryAfterMs <= 0) this.notifyQueue(job.queue);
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

export const memoryQueueDriver: DriverDefinition<MemoryQueue> = {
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

export default memoryQueueDriver;
