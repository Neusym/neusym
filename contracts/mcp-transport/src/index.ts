import assert from 'node:assert/strict';
import { sha256Hex, stableJson, type EventContract, type PortContract, type TenantBinding } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const MCP_TRANSPORT_PORT = 'mcp-transport@1' as const;
export const EVENT_MCP_SCHEMA_DRIFT = 'mcp.schema_drift' as const;

export const MCP_TRANSPORT_EVENTS: readonly EventContract[] = (contractJson.events ?? []) as readonly EventContract[];

export interface McpSchemaDriftPayload {
  readonly server: string;
  readonly remoteName: string;
  readonly expectedSha256: string;
  readonly actualSha256?: string;
  readonly reason: 'tool_missing' | 'schema_changed' | 'driver_hash_mismatch';
}

export const CODE_MCP_SCHEMA_DRIFT = 'MCP_SCHEMA_DRIFT' as const;
export const CODE_MCP_SERVER_UNKNOWN = 'MCP_SERVER_UNKNOWN' as const;
export const CODE_MCP_TOOL_NOT_FOUND = 'MCP_TOOL_NOT_FOUND' as const;
export const CODE_MCP_TOOL_ERROR = 'MCP_TOOL_ERROR' as const;
/** `McpCallToolRequest.idempotencyKey` is not 1-255 visible ASCII characters (it could not be a header). */
export const CODE_MCP_INVALID_IDEMPOTENCY_KEY = 'MCP_INVALID_IDEMPOTENCY_KEY' as const;
/** The header name an HTTP transport sends `McpCallToolRequest.idempotencyKey` in. */
export const MCP_IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key' as const;

export const MCP_TRANSPORT_CONTRACT: PortContract = {
  port: MCP_TRANSPORT_PORT,
  kind: 'driver',
  capabilities: contractJson.capabilities,
  members: contractJson.members,
  readMembers: contractJson.readMembers,
  tenantBinding: contractJson.tenantBinding as Readonly<Record<string, TenantBinding>>,
  description: contractJson.description,
};

/** Computes the canonical SHA-256 hex digest of an MCP tool's remote JSON schema. */
export function computeMcpSchemaSha256(schema: unknown): string {
  return sha256Hex(stableJson(schema));
}

export interface McpRemoteToolDescriptor {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  /** Lowercase 64-hex SHA-256 digest of the remote schema (`computeMcpSchemaSha256`). */
  readonly schemaSha256: string;
}

export interface McpListToolsRequest {
  readonly tenantId?: string;
  readonly server: string;
  readonly signal?: AbortSignal;
}

export interface McpCallToolRequest {
  readonly tenantId?: string;
  readonly server: string;
  readonly name: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /**
   * The call's operation key, for a server that deduplicates writes by it. A transport with a
   * request header sends it as `Idempotency-Key` (HTTP); others ignore it. 1-255 visible ASCII
   * characters; anything else is refused (`MCP_INVALID_IDEMPOTENCY_KEY`).
   */
  readonly idempotencyKey?: string;
}

export interface McpCallToolResult {
  readonly content: readonly unknown[];
  readonly isError: boolean;
}

export interface McpTransportDriver {
  listTools(request: McpListToolsRequest): Promise<readonly McpRemoteToolDescriptor[]>;
  callTool(request: McpCallToolRequest): Promise<McpCallToolResult>;
}

export interface McpTransportContractFixture {
  readonly transport: McpTransportDriver;
  readonly tenantId: string;
  readonly server: string;
  readonly knownToolName: string;
  readonly sampleArgs: Readonly<Record<string, unknown>>;
  readonly cleanup?: () => Promise<void> | void;
}

export type McpTransportContractFixtureBuilder =
  | (() => Promise<McpTransportContractFixture> | McpTransportContractFixture);

export interface McpTransportContractCase {
  readonly name: string;
  run(): Promise<void>;
}

const SHA256_RE = /^[0-9a-f]{64}$/;

export function buildMcpTransportContractCases(
  createFixture: McpTransportContractFixtureBuilder
): readonly McpTransportContractCase[] {
  const withFixture = async (fn: (f: McpTransportContractFixture) => Promise<void>): Promise<void> => {
    const f = await createFixture();
    try {
      await fn(f);
    } finally {
      await f.cleanup?.();
    }
  };

  return [
    {
      name: 'lists tools for a configured server with valid 64-hex schemaSha256 digests',
      run: () =>
        withFixture(async (f) => {
          const tools = await f.transport.listTools({ tenantId: f.tenantId, server: f.server });
          assert.ok(Array.isArray(tools) && tools.length > 0);
          const match = tools.find((t) => t.name === f.knownToolName);
          assert.ok(match !== undefined, `expected tool "${f.knownToolName}" in listTools`);
          assert.match(match!.schemaSha256, SHA256_RE);
          assert.equal(typeof match!.inputSchema, 'object');
        }),
    },
    {
      name: 'executes a known tool and returns a structured { content, isError } result',
      run: () =>
        withFixture(async (f) => {
          const res = await f.transport.callTool({
            tenantId: f.tenantId,
            server: f.server,
            name: f.knownToolName,
            args: f.sampleArgs,
            timeoutMs: 5_000,
          });
          assert.ok(Array.isArray(res.content));
          assert.equal(typeof res.isError, 'boolean');
        }),
    },
    {
      name: 'rejects unknown servers with MCP_SERVER_UNKNOWN and unknown tools with MCP_TOOL_NOT_FOUND',
      run: () =>
        withFixture(async (f) => {
          await assert.rejects(
            () => f.transport.listTools({ tenantId: f.tenantId, server: 'nonexistent-mcp-server' }),
            (err: unknown) => (err as { code?: unknown })?.code === CODE_MCP_SERVER_UNKNOWN
          );
          await assert.rejects(
            () =>
              f.transport.callTool({
                tenantId: f.tenantId,
                server: f.server,
                name: 'nonexistent-remote-tool',
                args: {},
              }),
            (err: unknown) => (err as { code?: unknown })?.code === CODE_MCP_TOOL_NOT_FOUND
          );
        }),
    },
  ];
}
