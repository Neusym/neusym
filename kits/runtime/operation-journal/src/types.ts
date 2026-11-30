import type { RuntimeHandles } from '@neusym/sdk';

export interface OperationJournalRuntime {
  readonly handles: RuntimeHandles;
  readonly probeBaseDelayMs: number;
  readonly probeMaxDelayMs: number;
  readonly maxProbeAttempts: number;
  readonly preparedStaleMs: number;
}
