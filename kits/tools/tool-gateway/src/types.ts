import type { ToolDefinition, ToolDescriptor } from '@nsym/contract-tools';
import type { RuntimeHandles } from '@nsym/sdk';

/** A registered tool: the public, frozen description and the implementation only `invoke` calls. */
export interface RegisteredTool {
  readonly descriptor: ToolDescriptor;
  readonly execute: ToolDefinition['execute'];
  readonly readTargetState?: NonNullable<ToolDefinition['readTargetState']>;
  readonly probeOperation?: NonNullable<ToolDefinition['probeOperation']>;
}

export interface ToolGatewayRuntime {
  readonly handles: RuntimeHandles;
  readonly enforceFreshness: boolean;
  readonly maxClockSkewMs: number;
  readonly declassificationAllowlist: Set<string>;
  readonly maxDeclassifiedStringLength: number;
  readonly maxDeclassifiedBytes: number;
  readonly registry: Map<string, RegisteredTool>;
}
