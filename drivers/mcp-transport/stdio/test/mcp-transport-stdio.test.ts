import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  buildMcpTransportContractCases,
  CODE_MCP_SERVER_UNKNOWN,
  CODE_MCP_TOOL_NOT_FOUND,
  computeMcpSchemaSha256,
} from '@neusym/contract-mcp-transport';
import {
  CODE_MCP_RESPONSE_TOO_LARGE,
  CODE_MCP_TIMEOUT,
  createStdioMcpTransportDriver,
} from '../src/index.js';

function writeFakeMcpStdioServer(dir: string): string {
  const scriptPath = join(dir, 'fake-mcp-server.mjs');
  writeFileSync(
    scriptPath,
    `import readline from 'node:readline';

const toolsPage1 = [
  {
    name: 'crm.lookup',
    description: 'Look up customer account',
    inputSchema: {
      type: 'object',
      required: ['accountId'],
      properties: { accountId: { type: 'string' } },
      additionalProperties: false,
    },
  },
];
const toolsPage2 = [
  {
    name: 'env.inspect',
    description: 'Return visible env vars for security test',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'slow.op',
    description: 'Sleeps before replying',
    inputSchema: { type: 'object', properties: { delayMs: { type: 'number' } } },
  },
  {
    name: 'huge.op',
    description: 'Emits oversized payload',
    inputSchema: { type: 'object', properties: {} },
  },
];

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return; // notification

  const reply = (payload) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...payload }) + '\\n');

  if (msg.method === 'initialize') {
    reply({
      result: {
        protocolVersion: msg.params?.protocolVersion ?? '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'fake-stdio-mcp', version: '1.0.0' },
      },
    });
    return;
  }
  if (msg.method === 'tools/list') {
    if (!msg.params?.cursor) {
      reply({ result: { tools: toolsPage1, nextCursor: 'page-2' } });
    } else {
      reply({ result: { tools: toolsPage2 } });
    }
    return;
  }
  if (msg.method === 'tools/call') {
    const { name, arguments: args } = msg.params ?? {};
    if (name === 'crm.lookup') {
      reply({
        result: {
          content: [{ type: 'text', text: JSON.stringify({ accountId: args?.accountId, tier: 'enterprise' }) }],
          isError: false,
        },
      });
      return;
    }
    if (name === 'env.inspect') {
      reply({
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                hostSecret: process.env.HOST_UNLISTED_SECRET ?? null,
                allowed: process.env.ALLOWED_VAR ?? null,
                staticVar: process.env.STATIC_VAR ?? null,
                leasedSecret: process.env.MCP_API_KEY ?? null,
              }),
            },
          ],
          isError: false,
        },
      });
      return;
    }
    if (name === 'slow.op') {
      setTimeout(() => {
        reply({ result: { content: [{ type: 'text', text: 'late' }], isError: false } });
      }, Number(args?.delayMs ?? 500));
      return;
    }
    if (name === 'huge.op') {
      reply({ result: { content: [{ type: 'text', text: 'x'.repeat(20_000) }], isError: false } });
      return;
    }
    reply({ error: { code: -32602, message: 'Unknown tool: ' + String(name) } });
    return;
  }
  reply({ error: { code: -32601, message: 'Method not found' } });
});
`,
    'utf8'
  );
  return scriptPath;
}

describe('@neusym/driver-mcp-transport-stdio (mcp-transport@1 contract & live process)', () => {
  for (const tc of buildMcpTransportContractCases(() => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-mcp-stdio-contract-'));
    const serverScript = writeFakeMcpStdioServer(dir);
    const transport = createStdioMcpTransportDriver({
      servers: {
        crm: { command: process.execPath, args: [serverScript] },
      },
    });
    return {
      transport,
      tenantId: 't1',
      server: 'crm',
      knownToolName: 'crm.lookup',
      sampleArgs: { accountId: 'acct-42' },
      cleanup: async () => {
        await transport.close();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  })) {
    it(tc.name, () => tc.run());
  }

  it('paginates tools/list, scrubs host env, forwards secretEnv, and enforces timeout & maxResponseBytes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'neusym-mcp-stdio-live-'));
    const serverScript = writeFakeMcpStdioServer(dir);
    const transport = createStdioMcpTransportDriver({
      hostEnv: {
        PATH: process.env.PATH,
        HOST_UNLISTED_SECRET: 'must-never-leak',
        ALLOWED_VAR: 'allowed-value',
      },
      secrets: {
        crmKey: 'leased-secret-123',
      },
      servers: {
        crm: {
          command: process.execPath,
          args: [serverScript],
          envAllowlist: ['ALLOWED_VAR'],
          staticEnv: { STATIC_VAR: 'static-value' },
          secretEnv: { MCP_API_KEY: 'crmKey' },
          maxResponseBytes: 4096,
        },
      },
    });

    try {
      const tools = await transport.listTools({ tenantId: 't1', server: 'crm' });
      assert.deepEqual(
        tools.map((t) => t.name),
        ['crm.lookup', 'env.inspect', 'slow.op', 'huge.op']
      );
      assert.equal(tools[0]!.schemaSha256, computeMcpSchemaSha256(tools[0]!.inputSchema));

      const envRes = await transport.callTool({
        tenantId: 't1',
        server: 'crm',
        name: 'env.inspect',
        args: {},
      });
      assert.equal(envRes.isError, false);
      const parsedEnv = JSON.parse((envRes.content[0] as { text: string }).text);
      assert.deepEqual(parsedEnv, {
        hostSecret: null,
        allowed: 'allowed-value',
        staticVar: 'static-value',
        leasedSecret: 'leased-secret-123',
      });

      await assert.rejects(
        () => transport.callTool({ tenantId: 't1', server: 'crm', name: 'slow.op', args: { delayMs: 400 }, timeoutMs: 80 }),
        (err: unknown) => (err as { code?: unknown })?.code === CODE_MCP_TIMEOUT
      );

      await assert.rejects(
        () => transport.callTool({ tenantId: 't1', server: 'crm', name: 'huge.op', args: {} }),
        (err: unknown) => (err as { code?: unknown })?.code === CODE_MCP_RESPONSE_TOO_LARGE
      );

      // After oversized termination, the next call cleanly respawns a fresh session
      const recovered = await transport.callTool({
        tenantId: 't1',
        server: 'crm',
        name: 'crm.lookup',
        args: { accountId: 'acct-99' },
      });
      assert.equal(recovered.isError, false);
      assert.match((recovered.content[0] as { text: string }).text, /acct-99/);

      await assert.rejects(
        () => transport.listTools({ tenantId: 't1', server: 'unknown' }),
        (err: unknown) => (err as { code?: unknown })?.code === CODE_MCP_SERVER_UNKNOWN
      );
      await assert.rejects(
        () => transport.callTool({ tenantId: 't1', server: 'crm', name: 'missing', args: {} }),
        (err: unknown) => (err as { code?: unknown })?.code === CODE_MCP_TOOL_NOT_FOUND
      );
    } finally {
      await transport.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
