import type { ToolDefinition, ToolDescriptor } from '@neusym/contract-tools';
import type { RuntimeHandles } from '@neusym/sdk';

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
  /** Honor a tool's own `untrusted: false` only for tools `trustedReadAllowlist` matches. */
  readonly requireAllowlistForTrustedRead: boolean;
  /** Exact tool names, or `prefix.*` namespaces. */
  readonly trustedReadAllowlist: readonly string[];
  readonly registry: Map<string, RegisteredTool>;
}
