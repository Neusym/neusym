import type { RuntimeHandles } from '@nsym/sdk';

export interface ConvergenceRuntime {
  readonly handles: RuntimeHandles;
  readonly maxSameSawRepeats: number;
  readonly maxDeadEnds: number;
  readonly maxSawChars: number;
  readonly autoTrackTaskFailures: boolean;
  readonly autoTrackToolFailures: boolean;
}
