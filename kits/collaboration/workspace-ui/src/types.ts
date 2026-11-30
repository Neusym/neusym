import type { RuntimeHandles } from '@neusym/sdk';

export interface WorkspaceUiRuntime {
  readonly handles: RuntimeHandles;
  readonly maxActivityPerTask: number;
}
