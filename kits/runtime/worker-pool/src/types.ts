import type { QueuePlatformKitPort } from '@nsym/contract-queue';
import type { TaskOrigin } from '@nsym/contract-workers';
import type { IssueContextInput, RuntimeContext, RuntimeHandles } from '@nsym/sdk';

export interface WorkerPoolRuntime {
  readonly handles: RuntimeHandles;
  readonly concurrency: number;
  readonly leaseMs: number;
  readonly maxAttempts: number;
  readonly retryAfterMs: number;
  readonly maxRetryAfterMs: number;
  readonly allowedRoles: string[];
  readonly serveDefault: boolean;
  readonly servedQueues: readonly string[];
  nextQueueIndex: number;
  readonly issueContext: (input: IssueContextInput) => RuntimeContext;
  readonly queue: QueuePlatformKitPort;
  readonly latestWakeOrigin: Map<string, TaskOrigin>;
  readonly settledDeadJobs: Set<string>;
}
