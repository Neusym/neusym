import {
  CODE_MCP_SERVER_UNKNOWN,
  CODE_MCP_TOOL_NOT_FOUND,
  computeMcpSchemaSha256,
  MCP_TRANSPORT_CONTRACT,
  type McpCallToolRequest,
  type McpCallToolResult,
  type McpListToolsRequest,
  type McpRemoteToolDescriptor,
  type McpTransportEngine,
} from '@neusym/contract-mcp-transport';
import type { EngineDefinition, EngineManifest } from '@neusym/sdk';
import engineJson from '../engine.json' with { type: 'json' };

export const SCRIPTED_MCP_TRANSPORT_MANIFEST: EngineManifest = engineJson as EngineManifest;

export interface ScriptedMcpToolSpec {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  /** Optional override for schema drift tests; defaults to `computeMcpSchemaSha256(inputSchema)`. */
  readonly schemaSha256?: string;
}

export interface ScriptedMcpServerSpec {
  readonly tools: readonly ScriptedMcpToolSpec[];
  readonly call?: (
    request: McpCallToolRequest
  ) => McpCallToolResult | Promise<McpCallToolResult>;
}

export interface ScriptedMcpTransportOptions {
  readonly servers?: Readonly<Record<string, ScriptedMcpServerSpec>>;
}

function codedError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

export function createScriptedMcpTransportEngine(
  options: ScriptedMcpTransportOptions = {}
): McpTransportEngine {
  const servers = options.servers ?? {};

  return {
    async listTools(request: McpListToolsRequest): Promise<readonly McpRemoteToolDescriptor[]> {
      if (!Object.hasOwn(servers, request.server)) {
        throw codedError(CODE_MCP_SERVER_UNKNOWN, `Unknown MCP server "${request.server}".`);
      }
      const spec = servers[request.server]!;
      return spec.tools.map((t) => ({
        name: t.name,
        ...(t.description !== undefined ? { description: t.description } : {}),
        inputSchema: structuredClone(t.inputSchema),
        schemaSha256: t.schemaSha256 ?? computeMcpSchemaSha256(t.inputSchema),
      }));
    },

    async callTool(request: McpCallToolRequest): Promise<McpCallToolResult> {
      if (!Object.hasOwn(servers, request.server)) {
        throw codedError(CODE_MCP_SERVER_UNKNOWN, `Unknown MCP server "${request.server}".`);
      }
      const spec = servers[request.server]!;
      const tool = spec.tools.find((t) => t.name === request.name);
      if (!tool) {
        throw codedError(
          CODE_MCP_TOOL_NOT_FOUND,
          `Unknown MCP tool "${request.name}" on server "${request.server}".`
        );
      }
      if (spec.call) {
        return spec.call(request);
      }
      return {
        content: [{ type: 'text', text: JSON.stringify({ server: request.server, tool: request.name, args: request.args }) }],
        isError: false,
      };
    },
  };
}

export const scriptedMcpTransportEngine: EngineDefinition<McpTransportEngine> = {
  manifest: SCRIPTED_MCP_TRANSPORT_MANIFEST,
  contract: MCP_TRANSPORT_CONTRACT,
  create(env) {
    const servers =
      env.runtime?.servers && typeof env.runtime.servers === 'object' && !Array.isArray(env.runtime.servers)
        ? (env.runtime.servers as Readonly<Record<string, ScriptedMcpServerSpec>>)
        : undefined;
    return createScriptedMcpTransportEngine({
      ...(servers !== undefined ? { servers } : {}),
    });
  },
};

export default scriptedMcpTransportEngine;
