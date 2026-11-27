import type { RuntimeHandles } from '@nsym/sdk';

export interface WorkspaceUiRuntime {
  readonly handles: RuntimeHandles;
  readonly maxActivityPerTask: number;
}
