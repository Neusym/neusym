import type { RuntimeHandles } from '@neusym/sdk';

export interface ActionGateRuntime {
  readonly handles: RuntimeHandles;
  readonly standingSealMode: "off" | "enforce";
}
