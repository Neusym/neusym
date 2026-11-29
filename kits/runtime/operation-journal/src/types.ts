import type { RuntimeHandles } from '@nsym/sdk';

export interface OperationJournalRuntime {
  readonly handles: RuntimeHandles;
  readonly probeBaseDelayMs: number;
  readonly probeMaxDelayMs: number;
  readonly maxProbeAttempts: number;
  readonly preparedStaleMs: number;
}
