import { MCP_TRANSPORT_CONTRACT, MCP_TRANSPORT_EVENTS } from '@neusym/contract-mcp-transport';
import { TOOLS_CONTRACT } from '@neusym/contract-tools';
import type { KitDefinition } from '@neusym/sdk';
import { parseBridgedTools } from './config.js';
import { MCP_BRIDGE_KIT } from './constants.js';
import { registerBridgedTools } from './tools.js';
import type { McpBridgeRuntime } from './types.js';

export { CODE_MCP_DECLASSIFY_EXTRACT_FAILED, MCP_BRIDGE_KIT } from './constants.js';
export type {
  McpBridgedToolConfig,
  McpDeclassifiesConfig,
  McpIsErrorOutcome,
  McpProbeReaderConfig,
  McpTargetStateReaderConfig,
} from './types.js';

export const mcpBridgeKit: KitDefinition = {
  manifest: MCP_BRIDGE_KIT,
  contracts: {
    ports: [TOOLS_CONTRACT, MCP_TRANSPORT_CONTRACT],
    events: MCP_TRANSPORT_EVENTS,
  },
  create(handles, config) {
    const rt: McpBridgeRuntime = {
      handles,
      defaultTimeoutMs: (config.defaultTimeoutMs as number | undefined) ?? 30_000,
      schemaPinCacheMs: (config.schemaPinCacheMs as number | undefined) ?? 0,
      configuredTools: parseBridgedTools(config.tools),
      verifiedPins: new Map<string, number>(),
    };
    return {
      start() {
        registerBridgedTools(rt);
      },
    };
  },
};

export function createMcpBridgeKit(): KitDefinition {
  return mcpBridgeKit;
}

export default mcpBridgeKit;
