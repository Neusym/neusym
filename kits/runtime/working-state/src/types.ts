import type { RuntimeHandles } from '@neusym/sdk';

export interface WorkingStateRuntime {
  readonly handles: RuntimeHandles;
  readonly maxEntries: number;
  readonly maxCharsPerEntry: number;
  readonly autoRecordTaskFailures: boolean;
}
