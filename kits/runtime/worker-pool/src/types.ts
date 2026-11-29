import type { QueueFairnessMode, QueuePlatformKitPort } from '@nsym/contract-queue';
import type { TaskUrgency } from '@nsym/contract-tasks';
import type { TaskOrigin } from '@nsym/contract-workers';
import type { IssueContextInput, RuntimeContext, RuntimeHandles } from '@nsym/sdk';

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
  readonly settledDeadJobs: Set<string>;
}
