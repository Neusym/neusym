import type { QueuePlatformKitPort } from '@neusym/contract-queue';
import type { TimerRecord } from '@neusym/contract-scheduler';
import type { IssueContextInput, RuntimeContext, RuntimeHandles } from '@neusym/sdk';

/** Where a timer was scheduled, so its firing continues that trace one hop deeper in the event chain. */
export interface TimerOrigin {
  readonly traceId: string;
  readonly eventDepth: number;
}

/** A timer as stored: the record kits see, plus where it was scheduled (never handed out). */
export type StoredTimer = TimerRecord & { readonly origin?: TimerOrigin };

export interface TimerJobPayload {
  readonly timerId: string;
}

export interface SchedulerRuntime {
  readonly handles: RuntimeHandles;
  readonly fireBatchSize: number;
  readonly leaseMs: number;
  readonly maxAttempts: number;
  readonly retryAfterMs: number;
  readonly maxWaitSeconds: number;
  readonly issueContext: (input: IssueContextInput) => RuntimeContext;
  readonly queue: QueuePlatformKitPort;
  /** Ids of dead timer jobs already looked into, trimmed on each sweep to the queue's dead listing. */
  readonly settledDeadJobs: Set<string>;
}
