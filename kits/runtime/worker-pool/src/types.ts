import type { JobOrigin, JobRunner } from '@neusym/contract-jobs';
import type { QueueFairnessMode, QueuePlatformKitPort } from '@neusym/contract-queue';
import type { TaskUrgency } from '@neusym/contract-tasks';
import type { TaskOrigin } from '@neusym/contract-workers';
import type { IssueContextInput, RuntimeContext, RuntimeHandles } from '@neusym/sdk';

export interface StoredWakeOrigin {
  readonly id: string;
  readonly taskId: string;
  readonly origin: TaskOrigin;
  readonly updatedAt: string;
}

/**
 * A deferred kit job's record, kept under the job's queue key: what the job runs with, never read from
 * the queue. Written before the job is enqueued (so no job of ours is ever leased without one), then
 * bound to the id the queue gave the job: only that job runs with it.
 */
export interface StoredKitJob {
  readonly id: string;
  readonly tenantId: string;
  readonly queue: string;
  /** The fresh key the job was put on the queue under (one per job, never the kit's key). */
  readonly queueKey: string;
  /** The queue's id for the job, once enqueued. */
  readonly jobId?: string;
  readonly kind: string;
  readonly key: string;
  readonly payload: unknown;
  readonly origin: JobOrigin;
  readonly createdAt: string;
  readonly createdAtMs: number;
}

/**
 * The open jobs of one kit key, by queue key: at most two (one may run, one waits). Which job a defer
 * joins is decided from here, never from the queue's own per-key deduplication, which any kit bound
 * to `queue@1` can feed.
 */
export interface StoredKitSlots {
  readonly id: string;
  readonly tenantId: string;
  readonly kind: string;
  readonly key: string;
  readonly queueKeys: readonly string[];
}

/** A kind registered through `jobs@1` `registerRunner` in this process. */
export interface RegisteredJobKind {
  readonly kind: string;
  readonly queue: string;
  readonly runner: JobRunner<unknown>;
  /** The kit that registered it, as the kernel named it (`handles.callerKitId()`); absent when the host did. */
  readonly owner?: string;
  released: boolean;
}

export interface WorkerPoolRuntime {
  readonly handles: RuntimeHandles;
  readonly concurrency: number;
  readonly perTenantMaxConcurrency?: number;
  readonly fairness: QueueFairnessMode;
  readonly priorityByUrgency: Readonly<Record<TaskUrgency, number>>;
  readonly leaseMs: number;
  readonly maxAttempts: number;
  readonly retryAfterMs: number;
  readonly maxRetryAfterMs: number;
  readonly allowedRoles: string[];
  readonly serveDefault: boolean;
  readonly servedQueues: readonly string[];
  /** `roleConcurrencyCaps`: each group's role queues and how many of their jobs may run at once. */
  readonly roleCaps: readonly { readonly queues: ReadonlySet<string>; readonly max: number }[];
  /** Jobs this pool holds right now (leased and not yet ended), by queue: what the role caps count. */
  readonly heldByQueue: Map<string, number>;
  nextQueueIndex: number;
  draining: boolean;
  readonly inFlightRuns: Set<Promise<unknown>>;
  readonly issueContext: (input: IssueContextInput) => RuntimeContext;
  readonly queue: QueuePlatformKitPort;
  /**
   * Per queue, the dead jobs already settled, as ids. Each sweep trims it to the dead jobs the queue
   * still lists, so it never outgrows that listing and never forgets a job the queue still holds.
   */
  readonly settledDeadJobs: Map<string, Set<string>>;
  readonly jobMaxAttempts: number;
  readonly jobRetryAfterMs: number;
  readonly jobMaxRetryAfterMs: number;
  /** Kinds registered through `jobs@1`, by queue name (`jobs:<kind>`). */
  readonly jobKinds: Map<string, RegisteredJobKind>;
  /**
   * Each kind's latest registration in this process, released ones included, by kind: what a token
   * (which only names its kind) resolves to for `defer` and `release`, checked against its owner.
   */
  readonly jobRegistrations: Map<string, RegisteredJobKind>;
  /** Set once the pool first runs pending work, and when it stops: `registerRunner` is refused after. */
  jobRegistrationClosed: boolean;
  /** Set when the kit stops: every token is released. */
  stopped: boolean;
}
