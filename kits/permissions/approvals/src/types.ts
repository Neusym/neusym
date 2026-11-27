import type { RuntimeHandles } from '@nsym/sdk';

export interface ApprovalsRuntime {
  readonly handles: RuntimeHandles;
  readonly allowSelfApprove: boolean;
  readonly expireAfterMs: number;
}
