import type { RuntimeHandles } from '@nsym/sdk';

export interface WorkingStateRuntime {
  readonly handles: RuntimeHandles;
  readonly maxEntries: number;
  readonly maxCharsPerEntry: number;
  readonly autoRecordTaskFailures: boolean;
}
