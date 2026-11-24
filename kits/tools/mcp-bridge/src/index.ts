import {
  CODE_MCP_SCHEMA_DRIFT,
  MCP_TRANSPORT_CONTRACT,
  MCP_TRANSPORT_PORT,
  type McpTransportEngine,
} from '@nsym/contract-mcp-transport';
import {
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

function driftError(message: string): Error {
  return Object.assign(new Error(message), { code: CODE_MCP_SCHEMA_DRIFT });
}

export const mcpBridgeKit: KitDefinition = {
  manifest: MCP_BRIDGE_KIT,
  contracts: {
    ports: [TOOLS_CONTRACT, MCP_TRANSPORT_CONTRACT],
  },
  create(handles, config) {
    const defaultTimeoutMs = (config.defaultTimeoutMs as number | undefined) ?? 30_000;
    const configuredTools = ((config.tools as readonly McpBridgedToolConfig[] | undefined) ?? []).map((entry) => {
      if (!SHA256_HEX_RE.test(entry.schemaSha256)) {
        throw new Error(`mcp-bridge tool "${entry.name}" schemaSha256 must be a 64-character lowercase hex digest.`);
      }
      return entry;
    });

    /** Verified pins cached per (tenantId, server, remoteName) after matching listTools(). */
    const verifiedPins = new Set<string>();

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
              if (!verifiedPins.has(pinKey)) {
                const listed = await transport.listTools(env.ctx, {
                  tenantId: env.ctx.tenantId,
                  server: entry.server,
                });
                const remote = listed.find((t) => t.name === entry.remoteName);
                if (!remote) {
                  throw driftError(
                    `MCP tool "${entry.remoteName}" was not advertised by server "${entry.server}".`
                  );
                }
                if (remote.schemaSha256.toLowerCase() !== entry.schemaSha256) {
                  throw driftError(
                    `MCP schema drift detected for "${entry.server}/${entry.remoteName}": expected ${entry.schemaSha256}, server reported ${remote.schemaSha256}.`
                  );
                }
                verifiedPins.add(pinKey);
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
