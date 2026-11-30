import { describe, it } from 'node:test';
import { buildMcpTransportContractCases } from '@neusym/contract-mcp-transport';
import { createScriptedMcpTransportEngine } from '../src/index.js';

describe('@neusym/engine-mcp-transport-scripted (mcp-transport@1 contract suite)', () => {
  const cases = buildMcpTransportContractCases(() => ({
    transport: createScriptedMcpTransportEngine({
      servers: {
        docs: {
          tools: [
            {
              name: 'search_docs',
              description: 'Search remote documentation',
              inputSchema: {
                type: 'object',
                required: ['query'],
                properties: { query: { type: 'string' } },
              },
            },
          ],
          call: async (req) => ({
            content: [{ type: 'text', text: `match:${String(req.args.query)}` }],
            isError: false,
          }),
        },
      },
    }),
    tenantId: 't1',
    server: 'docs',
    knownToolName: 'search_docs',
    sampleArgs: { query: 'mcp' },
  }));

  for (const c of cases) {
    it(`contract: ${c.name}`, () => c.run());
  }
});
