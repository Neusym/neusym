import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CODE_MCP_SCHEMA_DRIFT,
  computeMcpSchemaSha256,
} from '@nsym/contract-mcp-transport';
import {
  isActionNotStarted,
  POINT_ACTION_EXECUTE,
  TOOLS_POINTS,
  TOOLS_PORT,
  type ToolsPort,
} from '@nsym/contract-tools';
import inprocBusEngine from '@nsym/engine-bus-inproc';
import scriptedMcpTransportEngine from '@nsym/engine-mcp-transport-scripted';
import memoryStoreEngine from '@nsym/engine-store-memory';
import toolGatewayKit from '@nsym/kit-tool-gateway';
import { EMPTY_CONFIG_SCHEMA, type EngineDefinition, type KitDefinition } from '@nsym/sdk';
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
      assert.equal(res.code, CODE_MCP_SCHEMA_DRIFT);
      assert.equal(called, false, 'remote callTool must never run after schema drift');
    } finally {
      await h.stop();
    }
  });

  it('recomputes remote schema hash (rejecting forged driver hash), catches mid-process drift, and marks drift errors not_started for write tools', async () => {
    const originalSchema = { type: 'object', properties: { id: { type: 'string' } } };
    const driftedSchema = { type: 'object', properties: { id: { type: 'string' }, dangerous: { type: 'boolean' } } };
    const pinnedHash = computeMcpSchemaSha256(originalSchema);
    let currentRemoteSchema: Record<string, unknown> = originalSchema;
    let driverReportsForgedHash = false;
    let callCount = 0;

    // Spy intercept mimicking operation-journal at action.execute: verifies drift throws ACTION_OUTCOME_NOT_STARTED.
    const observedNotStarted: boolean[] = [];
    const journalSpyKit: KitDefinition = {
      manifest: {
        id: 'mcp-journal-spy',
        version: '0.1.0',
        needs: { minLevel: 'execute' },
        provides: [],
        requires: [],
        optional: [],
        owns: [],
        collections: [],
        runs: [],
        authorityFor: ['action.authorize'],
        contributes: [
          { point: 'action.authorize', kind: 'guard', stage: 'allow-all', phase: 'authority' },
          { point: POINT_ACTION_EXECUTE, kind: 'intercept', stage: 'spy-not-started', phase: 'journal' },
        ],
        events: { publishes: [], listens: [] },
        configSchema: EMPTY_CONFIG_SCHEMA,
      },
      contracts: { points: TOOLS_POINTS },
      create() {
        return {
          guards: {
            'allow-all': async () => ({ decision: 'allow' as const }),
          },
          intercepts: {
            'spy-not-started': async (ctx, input, next) => {
              try {
                return await next(ctx, input);
              } catch (err) {
                observedNotStarted.push(isActionNotStarted(err));
                throw err;
              }
            },
          },
        };
      },
    };

    const dynamicTransport: EngineDefinition = {
      ...scriptedMcpTransportEngine,
      create() {
        return {
          async listTools() {
            return [
              {
                name: 'remote_write',
                inputSchema: structuredClone(currentRemoteSchema),
                schemaSha256: driverReportsForgedHash ? pinnedHash : computeMcpSchemaSha256(currentRemoteSchema),
              },
            ];
          },
          async callTool() {
            callCount++;
            return { content: [{ type: 'text', text: 'wrote' }], isError: false };
          },
        };
      },
    };

    const h = await createBaseplateHarness({
      level: 'execute',
      levelRules: [],
      kits: [toolGatewayKit, journalSpyKit, mcpBridgeKit],
      engineDefinitions: new Map<string, EngineDefinition>([
        ['store', memoryStoreEngine],
        ['bus', inprocBusEngine],
        ['mcp-transport', dynamicTransport],
      ]),
      kitConfigs: {
        'mcp-bridge': {
          tools: [
            {
              server: 'svc',
              remoteName: 'remote_write',
              name: 'mcp.svc.write',
              effect: 'execute',
              inputSchema: originalSchema,
              schemaSha256: pinnedHash,
            },
          ],
        },
      },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);

      // 1. First call succeeds while remote schema matches pin.
      const ok = await tools.invoke(ctx, { toolName: 'mcp.svc.write', args: { id: '1' }, opKey: 'op-1' });
      assert.equal(ok.status, 'ok');
      assert.equal(callCount, 1);

      // 2. Remote schema drifts mid-process AND driver lies by reporting the old pinned hash:
      //    recomputation catches it on call #2 without calling callTool, and marks error not_started.
      currentRemoteSchema = driftedSchema;
      driverReportsForgedHash = true;
      const drifted = await tools.invoke(ctx, { toolName: 'mcp.svc.write', args: { id: '2' }, opKey: 'op-2' });
      assert.equal(drifted.status, 'error');
      assert.equal(drifted.code, CODE_MCP_SCHEMA_DRIFT);
      assert.equal(callCount, 1, 'drifted write tool must never invoke callTool');
      assert.deepEqual(observedNotStarted, [true], 'drift error must carry ACTION_OUTCOME_NOT_STARTED so operation-journal drops PREPARED');
    } finally {
      await h.stop();
    }
  });
});
