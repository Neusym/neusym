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

/** A deferred kit job's record, kept under the job's id: what the job runs with, never read from the queue. */
export interface StoredKitJob {
  readonly id: string;
  readonly tenantId: string;
  readonly jobId: string;
  readonly queue: string;
  readonly kind: string;
  readonly key: string;
  readonly payload: unknown;
  readonly origin: JobOrigin;
  readonly createdAt: string;
}

/** A kind registered through `jobs@1` `registerRunner` in this process. */
export interface RegisteredJobKind {
  readonly kind: string;
  readonly queue: string;
  readonly runner: JobRunner<unknown>;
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
  /** The registration each token `registerRunner` returned stands for: the token object is the capability. */
  readonly jobTokens: WeakMap<object, RegisteredJobKind>;
  /** Set once the pool first runs pending work, and when it stops: `registerRunner` is refused after. */
  jobRegistrationClosed: boolean;
  /** Set when the kit stops: every token is released. */
  stopped: boolean;
}
