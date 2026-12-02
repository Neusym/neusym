import {
  CODE_MCP_SCHEMA_DRIFT,
  CODE_MCP_TOOL_ERROR,
  computeMcpSchemaSha256,
  EVENT_MCP_SCHEMA_DRIFT,
  MCP_TRANSPORT_CONTRACT,
  MCP_TRANSPORT_EVENTS,
  MCP_TRANSPORT_PORT,
  type McpSchemaDriftPayload,
  type McpTransportDriver,
} from '@neusym/contract-mcp-transport';
import {
  ACTION_OUTCOME_NOT_STARTED,
  findUnsafeDeclassificationSchema,
  TOOLS_CONTRACT,
  TOOLS_PORT,
  type ToolInputSchema,
  type ToolsPort,
} from '@neusym/contract-tools';
import {
  readOwnDottedPath,
  type ActionEffectKind,
  type JsonSchema,
  type KitDefinition,
  type KitDriverPort,
  type KitManifest,
  type RuntimeContext,
} from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const MCP_BRIDGE_KIT: KitManifest = kitJson as KitManifest;

export const CODE_MCP_DECLASSIFY_EXTRACT_FAILED = 'MCP_DECLASSIFY_EXTRACT_FAILED' as const;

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

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const MAX_ERROR_SUMMARY_CHARS = 500;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Marks a failure that happened before `callTool` ran as `not_started`, so an upstream
 * `operation-journal` drops its `PREPARED` intent instead of locking a write tool `UNKNOWN`.
 */
function notStarted(err: unknown): Error {
  const message = err instanceof Error ? err.message : String(err);
  const code =
    err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : undefined;
  return Object.assign(new Error(message, { cause: err }), {
    ...(code !== undefined ? { code } : {}),
    outcome: ACTION_OUTCOME_NOT_STARTED,
  });
}

function driftError(message: string): Error {
  return Object.assign(new Error(message), {
    code: CODE_MCP_SCHEMA_DRIFT,
    outcome: ACTION_OUTCOME_NOT_STARTED,
  });
}

function extractMcpErrorSummary(content: readonly unknown[], server: string, remoteName: string): string {
  const parts: string[] = [];
  for (const item of content) {
    if (isPlainRecord(item) && item.type === 'text' && typeof item.text === 'string') {
      const trimmed = item.text.trim();
      if (trimmed.length > 0) parts.push(trimmed);
    }
  }
  if (parts.length === 0) {
    return `MCP tool "${server}/${remoteName}" returned isError: true.`;
  }
  const joined = parts.join(' ');
  return joined.length > MAX_ERROR_SUMMARY_CHARS ? joined.slice(0, MAX_ERROR_SUMMARY_CHARS) : joined;
}

function extractDeclassifiedObject(
  content: readonly unknown[],
  parseTextJson: boolean,
  toolName: string
): Record<string, unknown> {
  if (content.length !== 1) {
    throw Object.assign(
      new Error(
        `MCP declassifying tool "${toolName}" expected a single content block, got ${content.length}.`
      ),
      { code: CODE_MCP_DECLASSIFY_EXTRACT_FAILED }
    );
  }
  const block = content[0];
  if (isPlainRecord(block)) {
    if (block.type === 'json') {
      const payload = 'json' in block ? block.json : block.data;
      if (isPlainRecord(payload)) {
        return structuredClone(payload);
      }
      throw Object.assign(
        new Error(`MCP declassifying tool "${toolName}" json content block did not contain a plain object.`),
        { code: CODE_MCP_DECLASSIFY_EXTRACT_FAILED }
      );
    }
    if (block.type === 'text' && parseTextJson && typeof block.text === 'string') {
      let parsed: unknown;
      try {
        parsed = JSON.parse(block.text);
      } catch (err) {
        throw Object.assign(
          new Error(
            `MCP declassifying tool "${toolName}" text block is not valid JSON: ${err instanceof Error ? err.message : String(err)}`
          ),
          { code: CODE_MCP_DECLASSIFY_EXTRACT_FAILED }
        );
      }
      if (isPlainRecord(parsed)) {
        return parsed;
      }
      throw Object.assign(
        new Error(`MCP declassifying tool "${toolName}" JSON text did not parse to a plain object.`),
        { code: CODE_MCP_DECLASSIFY_EXTRACT_FAILED }
      );
    }
  }
  throw Object.assign(
    new Error(`MCP declassifying tool "${toolName}" could not extract a structured plain object from content.`),
    { code: CODE_MCP_DECLASSIFY_EXTRACT_FAILED }
  );
}

function parseTargetStatePayload(content: readonly unknown[]): unknown {
  if (content.length === 1) {
    const block = content[0];
    if (isPlainRecord(block)) {
      if (block.type === 'json') {
        if ('json' in block) return block.json;
        if ('data' in block) return block.data;
      }
      if (block.type === 'text' && typeof block.text === 'string') {
        try {
          return JSON.parse(block.text);
        } catch {
          return { text: block.text };
        }
      }
    }
  }
  return { content: [...content] };
}

function mapReaderArgs(
  args: Readonly<Record<string, unknown>>,
  argMap: Readonly<Record<string, string>> | undefined
): Record<string, unknown> {
  if (!argMap) {
    return { ...args };
  }
  const mapped: Record<string, unknown> = {};
  for (const [readerParam, sourcePath] of Object.entries(argMap)) {
    if (Object.hasOwn(args, sourcePath)) {
      const val = args[sourcePath];
      if (val !== undefined) mapped[readerParam] = val;
    } else if (sourcePath.includes('.')) {
      const resolved = readOwnDottedPath(args, sourcePath);
      if (resolved.found && resolved.value !== undefined) {
        mapped[readerParam] = resolved.value;
      }
    }
  }
  return mapped;
}

export const mcpBridgeKit: KitDefinition = {
  manifest: MCP_BRIDGE_KIT,
  contracts: {
    ports: [TOOLS_CONTRACT, MCP_TRANSPORT_CONTRACT],
    events: MCP_TRANSPORT_EVENTS,
  },
  create(handles, config) {
    const defaultTimeoutMs = (config.defaultTimeoutMs as number | undefined) ?? 30_000;
    const schemaPinCacheMs = (config.schemaPinCacheMs as number | undefined) ?? 0;
    const configuredTools = ((config.tools as readonly McpBridgedToolConfig[] | undefined) ?? []).map((entry) => {
      if (!SHA256_HEX_RE.test(entry.schemaSha256)) {
        throw new Error(`mcp-bridge tool "${entry.name}" schemaSha256 must be a 64-character lowercase hex digest.`);
      }
      if (
        entry.isErrorOutcome !== undefined &&
        entry.isErrorOutcome !== 'rejected' &&
        entry.isErrorOutcome !== 'unknown'
      ) {
        throw new Error(
          `mcp-bridge tool "${entry.name}" isErrorOutcome must be "rejected" or "unknown", got "${String(entry.isErrorOutcome)}".`
        );
      }
      if (entry.parallelSafe === true && entry.effect !== 'read') {
        throw new Error(
          `mcp-bridge tool "${entry.name}" parallelSafe: true is only allowed when effect is "read" (got "${entry.effect}").`
        );
      }
      if (entry.idempotentByOpKey === true && entry.effect !== 'execute' && entry.effect !== 'commit') {
        throw new Error(
          `mcp-bridge tool "${entry.name}" idempotentByOpKey is only allowed when effect is "execute" or "commit" (got "${entry.effect}").`
        );
      }
      // A remote server can only deduplicate a retried write if it receives the opKey. Declaring
      // idempotency without forwarding it would let resilience retry an ambiguous write blind.
      if (entry.idempotentByOpKey === true && entry.opKeyArgName === undefined && entry.forwardHttpIdempotencyKey !== true) {
        throw new Error(
          `mcp-bridge tool "${entry.name}" idempotentByOpKey requires opKeyArgName or forwardHttpIdempotencyKey, so the remote server receives the opKey it deduplicates on.`
        );
      }
      if (
        (entry.forwardHttpIdempotencyKey === true || entry.opKeyFields !== undefined) &&
        entry.effect !== 'execute' &&
        entry.effect !== 'commit'
      ) {
        throw new Error(
          `mcp-bridge tool "${entry.name}" forwardHttpIdempotencyKey and opKeyFields are only allowed when effect is "execute" or "commit" (got "${entry.effect}").`
        );
      }
      if (entry.opKeyArgName !== undefined) {
        if (typeof entry.opKeyArgName !== 'string' || entry.opKeyArgName.trim().length === 0) {
          throw new Error(`mcp-bridge tool "${entry.name}" opKeyArgName must be a non-empty string.`);
        }
        if (entry.effect !== 'execute' && entry.effect !== 'commit') {
          throw new Error(
            `mcp-bridge tool "${entry.name}" opKeyArgName is only allowed when effect is "execute" or "commit" (got "${entry.effect}").`
          );
        }
      }
      if (entry.declassifies !== undefined) {
        if (entry.effect !== 'read') {
          throw new Error(
            `mcp-bridge tool "${entry.name}" declassifies is only allowed when effect is "read" (got "${entry.effect}").`
          );
        }
        const issues = findUnsafeDeclassificationSchema(entry.declassifies.outputSchema);
        if (issues.length > 0) {
          throw new Error(
            `mcp-bridge tool "${entry.name}" has unsafe declassification outputSchema: ${issues.join(' ')}`
          );
        }
      }
      if (entry.targetStateReader !== undefined) {
        if (entry.effect !== 'commit') {
          throw new Error(
            `mcp-bridge tool "${entry.name}" targetStateReader is only allowed when effect is "commit" (got "${entry.effect}").`
          );
        }
        if (
          typeof entry.targetStateReader.remoteName !== 'string' ||
          entry.targetStateReader.remoteName.trim().length === 0
        ) {
          throw new Error(`mcp-bridge tool "${entry.name}" targetStateReader.remoteName must be a non-empty string.`);
        }
        if (!SHA256_HEX_RE.test(entry.targetStateReader.schemaSha256)) {
          throw new Error(
            `mcp-bridge tool "${entry.name}" targetStateReader.schemaSha256 must be a 64-character lowercase hex digest.`
          );
        }
      }
      return entry;
    });

    /** Verified pin timestamps per `(tenantId, server, remoteName)` when `schemaPinCacheMs > 0`. */
    const verifiedPins = new Map<string, number>();

    return {
      start() {
        const tools = handles.requirePort<ToolsPort>(TOOLS_PORT);
        const transport = handles.requirePort<KitDriverPort<McpTransportDriver>>(MCP_TRANSPORT_PORT);

        const verifyRemoteSchemaPin = async (
          ctx: RuntimeContext,
          server: string,
          remoteName: string,
          expectedSha256: string
        ): Promise<void> => {
          const pinKey = `${ctx.tenantId}\u0000${server}\u0000${remoteName}\u0000${expectedSha256}`;
          const nowMs = ctx.nowMs();
          const cachedAt = verifiedPins.get(pinKey);
          const cacheFresh =
            schemaPinCacheMs > 0 &&
            cachedAt !== undefined &&
            nowMs >= cachedAt &&
            nowMs - cachedAt < schemaPinCacheMs;

          if (cacheFresh) return;

          let listed;
          try {
            listed = await transport.listTools(ctx, {
              tenantId: ctx.tenantId,
              server,
            });
          } catch (err) {
            throw notStarted(err);
          }
          const emitDrift = async (
            reason: McpSchemaDriftPayload['reason'],
            actualSha256?: string
          ): Promise<void> => {
            const payload: McpSchemaDriftPayload = {
              server,
              remoteName,
              expectedSha256,
              ...(actualSha256 !== undefined ? { actualSha256 } : {}),
              reason,
            };
            await handles
              .storeFor(ctx)
              .commit({
                events: [
                  {
                    type: EVENT_MCP_SCHEMA_DRIFT,
                    source: MCP_BRIDGE_KIT.id,
                    traceId: ctx.traceId,
                    payload,
                  },
                ],
              })
              .catch(() => undefined);
          };

          const remote = listed.find((t) => t.name === remoteName);
          if (!remote) {
            verifiedPins.delete(pinKey);
            await emitDrift('tool_missing');
            throw driftError(`MCP tool "${remoteName}" was not advertised by server "${server}".`);
          }
          // Recompute canonical SHA-256 directly from the remote schema; never trust a driver-claimed hash alone.
          const computedSha256 = computeMcpSchemaSha256(remote.inputSchema);
          if (computedSha256 !== expectedSha256) {
            verifiedPins.delete(pinKey);
            await emitDrift('schema_changed', computedSha256);
            throw driftError(
              `MCP schema drift detected for "${server}/${remoteName}": expected ${expectedSha256}, computed ${computedSha256} from remote schema.`
            );
          }
          if (remote.schemaSha256.toLowerCase() !== computedSha256) {
            verifiedPins.delete(pinKey);
            await emitDrift('driver_hash_mismatch', computedSha256);
            throw driftError(
              `MCP schema hash mismatch for "${server}/${remoteName}": driver reported ${remote.schemaSha256}, remote schema hashes to ${computedSha256}.`
            );
          }
          if (schemaPinCacheMs > 0) {
            verifiedPins.set(pinKey, nowMs);
          }
        };

        for (const entry of configuredTools) {
          const reader = entry.targetStateReader;
          tools.registerTool({
            name: entry.name,
            description: entry.description ?? `MCP tool "${entry.remoteName}" on server "${entry.server}".`,
            effect: entry.effect,
            inputSchema: entry.inputSchema,
            ...(entry.parallelSafe === true ? { parallelSafe: true } : {}),
            ...(entry.idempotentByOpKey === true ? { idempotentByOpKey: true } : {}),
            ...(entry.opKeyFields !== undefined ? { opKeyFields: entry.opKeyFields } : {}),
            ...(entry.declassifies !== undefined
              ? { declassifies: { outputSchema: entry.declassifies.outputSchema } }
              : {}),
            ...(reader !== undefined
              ? {
                  async readTargetState(args, env) {
                    const readerServer = reader.server ?? entry.server;
                    await verifyRemoteSchemaPin(
                      env.ctx,
                      readerServer,
                      reader.remoteName,
                      reader.schemaSha256
                    );
                    const readerArgs = mapReaderArgs(args, reader.argMap);
                    const result = await transport.callTool(env.ctx, {
                      tenantId: env.ctx.tenantId,
                      server: readerServer,
                      name: reader.remoteName,
                      args: readerArgs,
                      timeoutMs: reader.timeoutMs ?? entry.timeoutMs ?? defaultTimeoutMs,
                    });
                    if (result.isError) {
                      const summary = extractMcpErrorSummary(result.content, readerServer, reader.remoteName);
                      throw Object.assign(new Error(summary), { code: CODE_MCP_TOOL_ERROR, retryable: false });
                    }
                    return parseTargetStatePayload(result.content);
                  },
                }
              : {}),
            async execute(args, env) {
              await verifyRemoteSchemaPin(env.ctx, entry.server, entry.remoteName, entry.schemaSha256);

              const callArgs =
                entry.opKeyArgName !== undefined && env.opKey !== undefined
                  ? { ...args, [entry.opKeyArgName]: env.opKey }
                  : args;

              const result = await transport.callTool(env.ctx, {
                tenantId: env.ctx.tenantId,
                server: entry.server,
                name: entry.remoteName,
                args: callArgs,
                timeoutMs: entry.timeoutMs ?? defaultTimeoutMs,
                ...(entry.forwardHttpIdempotencyKey === true && env.opKey !== undefined ? { idempotencyKey: env.opKey } : {}),
              });

              if (result.isError) {
                const summary = extractMcpErrorSummary(result.content, entry.server, entry.remoteName);
                // The remote server answered: `isError` is its verdict, not a transport failure, so
                // repeating the call is not a retry (resilience) but a decision for reconciliation.
                throw Object.assign(new Error(summary), {
                  code: CODE_MCP_TOOL_ERROR,
                  retryable: false,
                  ...(entry.isErrorOutcome === 'rejected' ? { outcome: 'rejected' as const } : {}),
                });
              }

              if (entry.declassifies !== undefined) {
                const extracted = extractDeclassifiedObject(
                  result.content,
                  entry.declassifies.parseTextJson !== false,
                  entry.name
                );
                return { data: extracted };
              }

              // Leave `untrusted` unset so tool-gateway defaults external MCP output to untrusted.
              return {
                data: {
                  content: [...result.content],
                  isError: false,
                },
              };
            },
          });
        }
      },
    };
  },
};

export function createMcpBridgeKit(): KitDefinition {
  return mcpBridgeKit;
}

export default mcpBridgeKit;
