import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CODE_MCP_SCHEMA_DRIFT,
  computeMcpSchemaSha256,
} from '@nsym/contract-mcp-transport';
import { TOOLS_PORT, type ToolsPort } from '@nsym/contract-tools';
import inprocBusEngine from '@nsym/engine-bus-inproc';
import scriptedMcpTransportEngine from '@nsym/engine-mcp-transport-scripted';
import memoryStoreEngine from '@nsym/engine-store-memory';
import toolGatewayKit from '@nsym/kit-tool-gateway';
import type { EngineDefinition } from '@nsym/sdk';
import { createBaseplateHarness } from '@nsym/testkit';
import mcpBridgeKit from '../src/index.js';

describe('@nsym/kit-mcp-bridge', () => {
  it('verifies pinned schemaSha256 once, executes remote tool, wraps { content, isError } as untrusted, and enforces level ceiling', async () => {
    const remoteSchema = {
      type: 'object',
      required: ['query'],
      properties: { query: { type: 'string', default: 'ignored-by-neusym' } },
    };
    const pinnedHash = computeMcpSchemaSha256(remoteSchema);
    let callCount = 0;

    const h = await createBaseplateHarness({
      level: 'draft',
      levelRules: [],
      kits: [toolGatewayKit, mcpBridgeKit],
      engineDefinitions: new Map<string, EngineDefinition>([
        ['store', memoryStoreEngine],
        ['bus', inprocBusEngine],
        ['mcp-transport', scriptedMcpTransportEngine],
      ]),
      runtimeOverrides: {
        'mcp-transport': {
          servers: {
            kb: {
              tools: [
                { name: 'kb_search', inputSchema: remoteSchema },
                { name: 'kb_deploy', inputSchema: { type: 'object', properties: {} } },
              ],
              call: async (req: { args: Readonly<Record<string, unknown>> }) => {
                callCount++;
                return {
                  content: [{ type: 'text', text: `found:${String(req.args.query)}` }],
                  isError: false,
                };
              },
            },
          },
        },
      },
      kitConfigs: {
        'mcp-bridge': {
          tools: [
            {
              server: 'kb',
              remoteName: 'kb_search',
              name: 'mcp.kb.search',
              effect: 'read',
              inputSchema: {
                type: 'object',
                required: ['query'],
                properties: { query: { type: 'string' } },
              },
              schemaSha256: pinnedHash,
            },
            {
              server: 'kb',
              remoteName: 'kb_deploy',
              name: 'mcp.kb.deploy',
              effect: 'execute',
              inputSchema: { type: 'object', properties: {} },
              schemaSha256: computeMcpSchemaSha256({ type: 'object', properties: {} }),
            },
          ],
        },
      },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);

      const res = await tools.invoke(ctx, {
        toolName: 'mcp.kb.search',
        args: { query: 'auth' },
      });
      assert.equal(res.status, 'ok');
      assert.equal(res.untrusted, true, 'MCP results default to untrusted');
      assert.deepEqual(res.data, {
        content: [{ type: 'text', text: 'found:auth' }],
        isError: false,
      });
      assert.equal(callCount, 1);

      // Execute-effect bridged tool is refused by level ceiling in a draft workspace.
      const denied = await tools.invoke(ctx, {
        toolName: 'mcp.kb.deploy',
        args: {},
      });
      assert.equal(denied.status, 'denied');
      assert.equal(denied.code, 'LEVEL_CEILING_DENIED');
      assert.equal(callCount, 1);
    } finally {
      await h.stop();
    }
  });

  it('refuses calls with MCP_SCHEMA_DRIFT when remote schema hash mismatches without invoking callTool', async () => {
    let called = false;
    const h = await createBaseplateHarness({
      level: 'draft',
      levelRules: [],
      kits: [toolGatewayKit, mcpBridgeKit],
      engineDefinitions: new Map<string, EngineDefinition>([
        ['store', memoryStoreEngine],
        ['bus', inprocBusEngine],
        ['mcp-transport', scriptedMcpTransportEngine],
      ]),
      runtimeOverrides: {
        'mcp-transport': {
          servers: {
            kb: {
              tools: [
                {
                  name: 'kb_search',
                  inputSchema: { type: 'object', properties: { query: { type: 'string' }, extra: { type: 'boolean' } } },
                },
              ],
              call: async () => {
                called = true;
                return { content: [], isError: false };
              },
            },
          },
        },
      },
      kitConfigs: {
        'mcp-bridge': {
          tools: [
            {
              server: 'kb',
              remoteName: 'kb_search',
              name: 'mcp.kb.search',
              effect: 'read',
              inputSchema: {
                type: 'object',
                required: ['query'],
                properties: { query: { type: 'string' } },
              },
              schemaSha256: '0'.repeat(64),
            },
          ],
        },
      },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const res = await tools.invoke(ctx, {
        toolName: 'mcp.kb.search',
        args: { query: 'drift' },
      });
      assert.equal(res.status, 'error');
      assert.ok(res.reason?.includes('MCP schema drift') || res.code === CODE_MCP_SCHEMA_DRIFT);
      assert.equal(called, false, 'remote callTool must never run after schema drift');
    } finally {
      await h.stop();
    }
  });
});
