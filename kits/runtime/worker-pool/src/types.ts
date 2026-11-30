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
}
