import {
  CODE_MCP_SCHEMA_DRIFT,
  computeMcpSchemaSha256,
  MCP_TRANSPORT_CONTRACT,
  MCP_TRANSPORT_PORT,
  type McpTransportEngine,
} from '@nsym/contract-mcp-transport';
import {
  ACTION_OUTCOME_NOT_STARTED,
  TOOLS_CONTRACT,
  TOOLS_PORT,
  type ToolInputSchema,
  type ToolsPort,
} from '@nsym/contract-tools';
import type { ActionEffectKind, KitDefinition, KitEnginePort, KitManifest } from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const MCP_BRIDGE_KIT: KitManifest = kitJson as KitManifest;

export interface McpBridgedToolConfig {
  readonly server: string;
  readonly remoteName: string;
  readonly name: string;
  readonly description?: string;
  readonly effect: ActionEffectKind;
  readonly inputSchema: ToolInputSchema;
  readonly schemaSha256: string;
  readonly timeoutMs?: number;
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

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

export const mcpBridgeKit: KitDefinition = {
  manifest: MCP_BRIDGE_KIT,
  contracts: {
    ports: [TOOLS_CONTRACT, MCP_TRANSPORT_CONTRACT],
  },
  create(handles, config) {
    const defaultTimeoutMs = (config.defaultTimeoutMs as number | undefined) ?? 30_000;
    const schemaPinCacheMs = (config.schemaPinCacheMs as number | undefined) ?? 0;
    const configuredTools = ((config.tools as readonly McpBridgedToolConfig[] | undefined) ?? []).map((entry) => {
      if (!SHA256_HEX_RE.test(entry.schemaSha256)) {
        throw new Error(`mcp-bridge tool "${entry.name}" schemaSha256 must be a 64-character lowercase hex digest.`);
      }
      return entry;
    });

    /** Verified pin timestamps per `(tenantId, server, remoteName)` when `schemaPinCacheMs > 0`. */
    const verifiedPins = new Map<string, number>();

    return {
      start() {
        const tools = handles.requirePort<ToolsPort>(TOOLS_PORT);
        const transport = handles.requirePort<KitEnginePort<McpTransportEngine>>(MCP_TRANSPORT_PORT);

        for (const entry of configuredTools) {
          tools.registerTool({
            name: entry.name,
            description: entry.description ?? `MCP tool "${entry.remoteName}" on server "${entry.server}".`,
            effect: entry.effect,
            inputSchema: entry.inputSchema,
            async execute(args, env) {
              const pinKey = `${env.ctx.tenantId}\u0000${entry.server}\u0000${entry.remoteName}`;
              const nowMs = env.ctx.nowMs();
              const cachedAt = verifiedPins.get(pinKey);
              const cacheFresh =
                schemaPinCacheMs > 0 && cachedAt !== undefined && nowMs >= cachedAt && nowMs - cachedAt < schemaPinCacheMs;

              if (!cacheFresh) {
                let listed;
                try {
                  listed = await transport.listTools(env.ctx, {
                    tenantId: env.ctx.tenantId,
                    server: entry.server,
                  });
                } catch (err) {
                  throw notStarted(err);
                }
                const remote = listed.find((t) => t.name === entry.remoteName);
                if (!remote) {
                  verifiedPins.delete(pinKey);
                  throw driftError(
                    `MCP tool "${entry.remoteName}" was not advertised by server "${entry.server}".`
                  );
                }
                // Recompute canonical SHA-256 directly from the remote schema; never trust a driver-claimed hash alone.
                const computedSha256 = computeMcpSchemaSha256(remote.inputSchema);
                if (computedSha256 !== entry.schemaSha256) {
                  verifiedPins.delete(pinKey);
                  throw driftError(
                    `MCP schema drift detected for "${entry.server}/${entry.remoteName}": expected ${entry.schemaSha256}, computed ${computedSha256} from remote schema.`
                  );
                }
                if (remote.schemaSha256.toLowerCase() !== computedSha256) {
                  verifiedPins.delete(pinKey);
                  throw driftError(
                    `MCP schema hash mismatch for "${entry.server}/${entry.remoteName}": driver reported ${remote.schemaSha256}, remote schema hashes to ${computedSha256}.`
                  );
                }
                if (schemaPinCacheMs > 0) {
                  verifiedPins.set(pinKey, nowMs);
                }
              }

              const result = await transport.callTool(env.ctx, {
                tenantId: env.ctx.tenantId,
                server: entry.server,
                name: entry.remoteName,
                args,
                timeoutMs: entry.timeoutMs ?? defaultTimeoutMs,
              });
              // Leave `untrusted` unset so tool-gateway defaults external MCP output to untrusted.
              return {
                data: {
                  content: [...result.content],
                  isError: result.isError,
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
