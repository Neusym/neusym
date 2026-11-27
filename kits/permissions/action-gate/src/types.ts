import type { RuntimeHandles } from '@nsym/sdk';

export interface ActionGateRuntime {
  readonly handles: RuntimeHandles;
  readonly standingSealMode: "off" | "enforce";
}
