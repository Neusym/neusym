import type { ToolInputSchema } from '@neusym/contract-tools';
import type { ActionEffectKind, JsonSchema, RuntimeHandles } from '@neusym/sdk';

export type McpIsErrorOutcome = 'rejected' | 'unknown';

export interface McpDeclassifiesConfig {
  readonly outputSchema: JsonSchema;
  readonly parseTextJson?: boolean;
}

export interface McpTargetStateReaderConfig {
  readonly server?: string;
  readonly remoteName: string;
  readonly schemaSha256: string;
  /** Maps each remote reader parameter name to a commit argument key (or dotted path). Defaults to forwarding commit `args`. */
  readonly argMap?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

export interface McpBridgedToolConfig {
  readonly server: string;
  readonly remoteName: string;
  readonly name: string;
  readonly description?: string;
  readonly effect: ActionEffectKind;
  readonly inputSchema: ToolInputSchema;
  readonly schemaSha256: string;
  readonly timeoutMs?: number;
  readonly isErrorOutcome?: McpIsErrorOutcome;
  readonly parallelSafe?: boolean;
  readonly idempotentByOpKey?: boolean;
  readonly opKeyArgName?: string;
  readonly forwardHttpIdempotencyKey?: boolean;
  readonly opKeyFields?: readonly string[];
  readonly declassifies?: McpDeclassifiesConfig;
  readonly targetStateReader?: McpTargetStateReaderConfig;
}

export interface McpBridgeRuntime {
  readonly handles: RuntimeHandles;
  readonly defaultTimeoutMs: number;
  readonly schemaPinCacheMs: number;
  readonly configuredTools: readonly McpBridgedToolConfig[];
  /** Verified pin timestamps per `(tenantId, server, remoteName)` when `schemaPinCacheMs > 0`. */
  readonly verifiedPins: Map<string, number>;
}
