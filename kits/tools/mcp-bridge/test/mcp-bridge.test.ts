import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { APPROVALS_PORT, type ApprovalsPort } from '@neusym/contract-approvals';
import {
  CONTEXT_KIND_TOOL_OUTPUT,
  POINT_CONTEXT_BUILD,
  toolContextSource,
  type ContextBuildInput,
} from '@neusym/contract-executor';
import { GRANTS_PORT, type GrantsPort } from '@neusym/contract-grants';
import {
  CODE_MCP_SCHEMA_DRIFT,
  CODE_MCP_TOOL_ERROR,
  computeMcpSchemaSha256,
  type McpCallToolRequest,
} from '@neusym/contract-mcp-transport';
import { OPERATIONS_PORT, type OperationsPort } from '@neusym/contract-operations';
import {
  CODE_DECLASSIFICATION_SCHEMA_FAILED,
  isActionNotStarted,
  POINT_ACTION_EXECUTE,
  TOOLS_POINTS,
  TOOLS_PORT,
  type ToolsPort,
} from '@neusym/contract-tools';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import scriptedMcpTransportDriver from '@neusym/driver-mcp-transport-scripted';
import memoryStoreDriver from '@neusym/driver-store-memory';
import actionGateKit from '@neusym/kit-action-gate';
import approvalsKit from '@neusym/kit-approvals';
import injectionGuardKit from '@neusym/kit-injection-guard';
import operationJournalKit from '@neusym/kit-operation-journal';
import toolGatewayKit from '@neusym/kit-tool-gateway';
import { EMPTY_CONFIG_SCHEMA, type ContextItem, type DriverDefinition, type KitDefinition } from '@neusym/sdk';
import { createBaseplateHarness } from '@neusym/testkit';
import { MAX_VERIFIED_PINS } from '../src/constants.js';
import { rememberVerifiedPin } from '../src/helpers.js';
import mcpBridgeKit, { CODE_MCP_DECLASSIFY_EXTRACT_FAILED } from '../src/index.js';

const taskCompleteStubKit: KitDefinition = {
  manifest: {
    id: 'stub-task-complete',
    version: '0.1.0',
    needs: { minLevel: 'execute' },
    provides: [],
    requires: [],
    optional: [],
    owns: [],
    collections: [],
    runs: ['task.complete'],
    authorityFor: ['task.complete'],
    contributes: [{ point: 'task.complete', kind: 'guard', stage: 'allow', phase: 'authority' }],
    events: { publishes: [], listens: [] },
    configSchema: EMPTY_CONFIG_SCHEMA,
  },
  // operation-journal already declares the task.complete point (TASKS_POINTS); this stub only claims its authority.
  create: () => ({ guards: { allow: () => ({ decision: 'allow' as const }) } }),
};

describe('@neusym/kit-mcp-bridge', () => {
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
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['mcp-transport', scriptedMcpTransportDriver],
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
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['mcp-transport', scriptedMcpTransportDriver],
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

    const dynamicTransport: DriverDefinition = {
      ...scriptedMcpTransportDriver,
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
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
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

  it('fails closed on isError: true with MCP_TOOL_ERROR and records UNKNOWN (default) or REJECTED in operation-journal instead of CONFIRMED', async () => {
    const schema = {
      type: 'object',
      required: ['itemId'],
      properties: { itemId: { type: 'string' } },
    };
    const pinnedHash = computeMcpSchemaSha256(schema);
    const observedCalls: Array<{ name: string; args: Readonly<Record<string, unknown>> }> = [];
    const observedKeys: Array<string | undefined> = [];

    const h = await createBaseplateHarness({
      level: 'execute',
      levelRules: [],
      kits: [toolGatewayKit, actionGateKit, operationJournalKit, taskCompleteStubKit, mcpBridgeKit],
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['mcp-transport', scriptedMcpTransportDriver],
      ]),
      runtimeOverrides: {
        'mcp-transport': {
          servers: {
            svc: {
              tools: [
                { name: 'mut_ambiguous', inputSchema: schema },
                { name: 'mut_precheck', inputSchema: schema },
              ],
              call: async (req: { name: string; args: Readonly<Record<string, unknown>>; idempotencyKey?: string }) => {
                observedCalls.push({ name: req.name, args: req.args });
                observedKeys.push(req.idempotencyKey);
                return {
                  content: [{ type: 'text', text: `remote failure for ${req.name}` }],
                  isError: true,
                };
              },
            },
          },
        },
      },
      kitConfigs: {
        'action-gate': { standingSealMode: 'enforce' },
        'mcp-bridge': {
          tools: [
            {
              server: 'svc',
              remoteName: 'mut_ambiguous',
              name: 'mcp.svc.ambiguous',
              effect: 'execute',
              inputSchema: {
                type: 'object',
                required: ['itemId'],
                properties: { itemId: { type: 'string' } },
              },
              schemaSha256: pinnedHash,
              idempotentByOpKey: true,
              opKeyArgName: 'idempotencyKey',
              forwardHttpIdempotencyKey: true,
            },
            {
              server: 'svc',
              remoteName: 'mut_precheck',
              name: 'mcp.svc.precheck',
              effect: 'execute',
              inputSchema: {
                type: 'object',
                required: ['itemId'],
                properties: { itemId: { type: 'string' } },
              },
              schemaSha256: pinnedHash,
              isErrorOutcome: 'rejected',
            },
          ],
        },
      },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'op1' });
      const grants = h.kernel.requirePort<GrantsPort>(GRANTS_PORT);
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const ops = h.kernel.requirePort<OperationsPort>(OPERATIONS_PORT);

      await grants.issueStandingSeal(ctx, {
        id: 'seal-mcp-exec',
        workKind: 'mcp-ops',
        policyVersion: 'v1',
        tools: ['mcp.svc.ambiguous', 'mcp.svc.precheck'],
        effects: ['execute'],
      });

      const callerArgs = { itemId: '42' };
      const amb = await tools.invoke(ctx, {
        toolName: 'mcp.svc.ambiguous',
        args: callerArgs,
        opKey: 'op-amb-1',
      });
      assert.equal(amb.status, 'error', JSON.stringify(amb));
      assert.equal(amb.code, CODE_MCP_TOOL_ERROR);
      assert.match(amb.reason ?? '', /remote failure for mut_ambiguous/);
      assert.deepEqual(callerArgs, { itemId: '42' }, 'caller args must not be mutated');
      assert.deepEqual(observedCalls[0], {
        name: 'mut_ambiguous',
        args: { itemId: '42', idempotencyKey: 'op-amb-1' },
      });
      assert.equal(observedKeys[0], 'op-amb-1', 'the key also goes to the transport (an HTTP Idempotency-Key header)');

      const ambOp = await ops.getByOpKey(ctx, 'op-amb-1');
      assert.ok(ambOp);
      assert.equal(ambOp.status, 'UNKNOWN', 'default isError: true write enters UNKNOWN, never CONFIRMED');
      assert.equal(ambOp.errorCode, CODE_MCP_TOOL_ERROR);

      const rej = await tools.invoke(ctx, {
        toolName: 'mcp.svc.precheck',
        args: { itemId: '99' },
        opKey: 'op-rej-1',
      });
      assert.equal(rej.status, 'error');
      assert.equal(rej.code, CODE_MCP_TOOL_ERROR);
      assert.equal(observedKeys[1], undefined, 'a tool that does not forward it sends none');

      const rejOp = await ops.getByOpKey(ctx, 'op-rej-1');
      assert.ok(rejOp);
      assert.equal(rejOp.status, 'REJECTED', 'isErrorOutcome: "rejected" transitions operation to REJECTED');
      assert.equal(rejOp.errorCode, CODE_MCP_TOOL_ERROR);
    } finally {
      await h.stop();
    }
  });

  it('settles an UNKNOWN write through its probeReader: confirmed, rejected, or still pending', async () => {
    const writeSchema = { type: 'object', required: ['orderId'], properties: { orderId: { type: 'string' } } };
    const statusSchema = { type: 'object', required: ['ref'], properties: { ref: { type: 'string' } } };
    const remoteStatus = new Map<string, string>();
    const probeArgs: Array<Readonly<Record<string, unknown>>> = [];
    const h = await createBaseplateHarness({
      level: 'execute',
      levelRules: [],
      kits: [toolGatewayKit, actionGateKit, operationJournalKit, taskCompleteStubKit, mcpBridgeKit],
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['mcp-transport', scriptedMcpTransportDriver],
      ]),
      runtimeOverrides: {
        'mcp-transport': {
          servers: {
            shop: {
              tools: [
                { name: 'place_order', inputSchema: writeSchema },
                { name: 'order_status', inputSchema: statusSchema },
              ],
              call: async (req: { name: string; args: Readonly<Record<string, unknown>> }) => {
                if (req.name === 'place_order') {
                  // The answer never says what happened: the write is journaled UNKNOWN.
                  return { content: [{ type: 'text', text: 'gateway timeout' }], isError: true };
                }
                probeArgs.push(req.args);
                const state = remoteStatus.get(String(req.args.ref)) ?? 'missing';
                return { content: [{ type: 'json', data: { order: { state } } }], isError: false };
              },
            },
          },
        },
      },
      kitConfigs: {
        'action-gate': { standingSealMode: 'enforce' },
        'mcp-bridge': {
          tools: [
            {
              server: 'shop',
              remoteName: 'place_order',
              name: 'shop.place_order',
              effect: 'execute',
              inputSchema: writeSchema,
              schemaSha256: computeMcpSchemaSha256(writeSchema),
              probeReader: {
                remoteName: 'order_status',
                schemaSha256: computeMcpSchemaSha256(statusSchema),
                opKeyArgName: 'ref',
                statusField: 'order.state',
                confirmedValues: ['placed', 'shipped'],
                rejectedValues: ['declined'],
                pendingValues: ['processing'],
              },
            },
          ],
        },
      },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'op1' });
      await h.kernel.requirePort<GrantsPort>(GRANTS_PORT).issueStandingSeal(ctx, {
        id: 'seal-shop',
        workKind: 'shop',
        policyVersion: 'v1',
        tools: ['shop.place_order'],
        effects: ['execute'],
      });
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const ops = h.kernel.requirePort<OperationsPort>(OPERATIONS_PORT);
      assert.equal(tools.getTool('shop.place_order')?.supportsProbe, true);
      for (const key of ['ord-1', 'ord-2', 'ord-3']) {
        await tools.invoke(ctx, { toolName: 'shop.place_order', args: { orderId: key }, opKey: key });
        assert.equal((await ops.getByOpKey(ctx, key))?.status, 'UNKNOWN');
      }
      remoteStatus.set('ord-1', 'shipped');
      remoteStatus.set('ord-2', 'declined');
      remoteStatus.set('ord-3', 'processing');
      const swept = await ops.sweepUnknown!(ctx);
      assert.deepEqual([swept.confirmed, swept.rejected, swept.pending], [1, 1, 1]);
      assert.deepEqual(probeArgs.map((a) => a.ref).sort(), ['ord-1', 'ord-2', 'ord-3'], 'the reader gets the operation key');
      const confirmed = await ops.getByOpKey(ctx, 'ord-1');
      assert.equal(confirmed?.status, 'CONFIRMED');
      assert.deepEqual((confirmed?.result as { data?: unknown }).data, { order: { state: 'shipped' } });
      assert.equal((await ops.getByOpKey(ctx, 'ord-2'))?.status, 'REJECTED');
      assert.equal((await ops.getByOpKey(ctx, 'ord-3'))?.status, 'UNKNOWN', 'a pending status is never guessed');
    } finally {
      await h.stop();
    }
  });

  it('binds commit approvals to live targetStateReader state and enforces MCP_SCHEMA_DRIFT on reader tools', async () => {
    const commitSchema = {
      type: 'object',
      required: ['changeId'],
      properties: { changeId: { type: 'string' } },
    };
    const readerSchema = {
      type: 'object',
      required: ['id'],
      properties: { id: { type: 'string' } },
    };
    let currentHeadRev = 'rev-1';
    let currentReaderSchema: Record<string, unknown> = readerSchema;
    const readerCalls: Array<Readonly<Record<string, unknown>>> = [];
    let commitExecuted = 0;
    let readerFails = false;
    let commitFails = false;

    const dynamicTransport: DriverDefinition = {
      ...scriptedMcpTransportDriver,
      create() {
        return {
          async listTools() {
            return [
              {
                name: 'apply_change',
                inputSchema: structuredClone(commitSchema),
                schemaSha256: computeMcpSchemaSha256(commitSchema),
              },
              {
                name: 'get_change_state',
                inputSchema: structuredClone(currentReaderSchema),
                schemaSha256: computeMcpSchemaSha256(currentReaderSchema),
              },
            ];
          },
          async callTool(req: McpCallToolRequest) {
            if (req.name === 'get_change_state') {
              readerCalls.push(req.args);
              if (readerFails) return { content: [{ type: 'text', text: 'state backend unavailable' }], isError: true };
              return {
                content: [{ type: 'text', text: JSON.stringify({ id: req.args.id, headRev: currentHeadRev }) }],
                isError: false,
              };
            }
            commitExecuted++;
            if (commitFails) return { content: [{ type: 'text', text: 'apply timed out upstream' }], isError: true };
            return {
              content: [{ type: 'text', text: JSON.stringify({ applied: true, headRev: currentHeadRev }) }],
              isError: false,
            };
          },
        };
      },
    };

    const h = await createBaseplateHarness({
      level: 'commit',
      levelRules: [],
      kits: [toolGatewayKit, actionGateKit, approvalsKit, operationJournalKit, taskCompleteStubKit, mcpBridgeKit],
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['mcp-transport', dynamicTransport],
      ]),
      kitConfigs: {
        'mcp-bridge': {
          tools: [
            {
              server: 'svc',
              remoteName: 'apply_change',
              name: 'mcp.svc.apply_change',
              effect: 'commit',
              inputSchema: {
                type: 'object',
                required: ['changeId'],
                properties: { changeId: { type: 'string' } },
              },
              schemaSha256: computeMcpSchemaSha256(commitSchema),
              targetStateReader: {
                remoteName: 'get_change_state',
                schemaSha256: computeMcpSchemaSha256(readerSchema),
                argMap: { id: 'changeId' },
              },
            },
          ],
        },
      },
    });
    try {
      const requester = h.kernel.createContext({ tenantId: 't1', actorId: 'agent-1' });
      const approver = h.kernel.createContext({ tenantId: 't1', actorId: 'human-1' });
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);
      const approvals = h.kernel.requirePort<ApprovalsPort>(APPROVALS_PORT);

      assert.equal(tools.getTool('mcp.svc.apply_change')?.bindsTargetState, true);

      // 1. Initial commit invoke pauses for approval bound to rev-1.
      const paused = await tools.invoke(requester, {
        toolName: 'mcp.svc.apply_change',
        args: { changeId: 'chg-7' },
        opKey: 'op-chg-7',
      });
      assert.equal(paused.status, 'require_approval');
      assert.ok(paused.wait?.ref);
      assert.deepEqual(readerCalls[0], { id: 'chg-7' });

      // 2. Remote state mutates to rev-2 before approver decides -> APPROVAL_TARGET_STATE_CHANGED.
      currentHeadRev = 'rev-2';
      const liveReadingAfterMutation = await tools.readTargetState!(approver, 'mcp.svc.apply_change', {
        changeId: 'chg-7',
      });
      assert.ok(liveReadingAfterMutation);
      await assert.rejects(
        () =>
          approvals.decideApproval(approver, paused.wait!.ref, {
            decision: 'approved',
            currentTargetStateHash: liveReadingAfterMutation.hash,
          }),
        (err: unknown) => (err as { code?: unknown })?.code === 'APPROVAL_TARGET_STATE_CHANGED'
      );
      assert.equal(commitExecuted, 0);

      // 3. Re-request approval on rev-2, approve with matching state hash, and execute commit cleanly.
      const paused2 = await tools.invoke(requester, {
        toolName: 'mcp.svc.apply_change',
        args: { changeId: 'chg-8' },
        opKey: 'op-chg-8',
      });
      assert.equal(paused2.status, 'require_approval');
      const liveReading2 = await tools.readTargetState!(approver, 'mcp.svc.apply_change', { changeId: 'chg-8' });
      assert.ok(liveReading2);
      await approvals.decideApproval(approver, paused2.wait!.ref, {
        decision: 'approved',
        currentTargetStateHash: liveReading2.hash,
      });

      const committed = await tools.invoke(requester, {
        toolName: 'mcp.svc.apply_change',
        args: { changeId: 'chg-8' },
        opKey: 'op-chg-8',
      });
      assert.equal(committed.status, 'ok');
      assert.equal(commitExecuted, 1);

      // 4. Reader schema drifts -> readTargetState throws MCP_SCHEMA_DRIFT and invoke refuses before execution.
      currentReaderSchema = {
        type: 'object',
        required: ['id'],
        properties: { id: { type: 'string' }, extra: { type: 'boolean' } },
      };
      await assert.rejects(
        () => tools.readTargetState!(approver, 'mcp.svc.apply_change', { changeId: 'chg-9' }),
        (err: unknown) => (err as { code?: unknown })?.code === CODE_MCP_SCHEMA_DRIFT
      );
      const driftedInvoke = await tools.invoke(requester, {
        toolName: 'mcp.svc.apply_change',
        args: { changeId: 'chg-9' },
        opKey: 'op-chg-9',
      });
      assert.equal(driftedInvoke.status, 'error');
      assert.equal(driftedInvoke.code, 'TARGET_STATE_UNREADABLE');
      assert.match(driftedInvoke.reason ?? '', /MCP schema drift/);
      assert.equal(commitExecuted, 1);

      // 5. A reader that answers isError fails closed: no state to bind an approval to, no commit.
      currentReaderSchema = readerSchema;
      readerFails = true;
      await assert.rejects(
        () => tools.readTargetState!(approver, 'mcp.svc.apply_change', { changeId: 'chg-10' }),
        (err: unknown) => (err as { code?: unknown })?.code === CODE_MCP_TOOL_ERROR
      );
      const unreadable = await tools.invoke(requester, {
        toolName: 'mcp.svc.apply_change',
        args: { changeId: 'chg-10' },
        opKey: 'op-chg-10',
      });
      assert.equal(unreadable.status, 'error');
      assert.equal(unreadable.code, 'TARGET_STATE_UNREADABLE');
      assert.equal(commitExecuted, 1);
      readerFails = false;

      // 6. An approved commit whose remote answers isError is journaled UNKNOWN, never CONFIRMED.
      const ops = h.kernel.requirePort<OperationsPort>(OPERATIONS_PORT);
      const paused3 = await tools.invoke(requester, {
        toolName: 'mcp.svc.apply_change',
        args: { changeId: 'chg-11' },
        opKey: 'op-chg-11',
      });
      assert.equal(paused3.status, 'require_approval');
      const liveReading3 = await tools.readTargetState!(approver, 'mcp.svc.apply_change', { changeId: 'chg-11' });
      await approvals.decideApproval(approver, paused3.wait!.ref, {
        decision: 'approved',
        currentTargetStateHash: liveReading3!.hash,
      });
      commitFails = true;
      const failedCommit = await tools.invoke(requester, {
        toolName: 'mcp.svc.apply_change',
        args: { changeId: 'chg-11' },
        opKey: 'op-chg-11',
      });
      assert.equal(failedCommit.status, 'error');
      assert.equal(failedCommit.code, CODE_MCP_TOOL_ERROR);
      assert.equal(commitExecuted, 2, 'the remote was called exactly once for chg-11');
      assert.equal((await ops.getByOpKey(requester, 'op-chg-11'))?.status, 'UNKNOWN');
    } finally {
      await h.stop();
    }
  });

  it('supports allowlisted declassifies passthrough through injection-guard and quarantines malformed payloads', async () => {
    const remoteSchema = {
      type: 'object',
      required: ['id'],
      properties: { id: { type: 'string' } },
    };
    const outputSchema = {
      type: 'object' as const,
      additionalProperties: false,
      required: ['status', 'count'],
      properties: {
        status: { type: 'string' as const, enum: ['clean', 'dirty'] },
        count: { type: 'integer' as const, minimum: 0, maximum: 100 },
      },
    };
    let mode: 'valid' | 'schema_bad' | 'not_json' = 'valid';

    const h = await createBaseplateHarness({
      level: 'draft',
      levelRules: [],
      kits: [toolGatewayKit, injectionGuardKit, mcpBridgeKit],
      driverDefinitions: new Map<string, DriverDefinition>([
        ['store', memoryStoreDriver],
        ['bus', inprocBusDriver],
        ['mcp-transport', scriptedMcpTransportDriver],
      ]),
      runtimeOverrides: {
        'mcp-transport': {
          servers: {
            inspector: {
              tools: [{ name: 'inspect_status', inputSchema: remoteSchema }],
              call: async () => {
                if (mode === 'valid') {
                  return {
                    content: [{ type: 'text', text: JSON.stringify({ status: 'clean', count: 3 }) }],
                    isError: false,
                  };
                }
                if (mode === 'schema_bad') {
                  return {
                    content: [{ type: 'text', text: JSON.stringify({ status: 'unexpected-value', count: 3 }) }],
                    isError: false,
                  };
                }
                return {
                  content: [{ type: 'text', text: 'unstructured prose response' }],
                  isError: false,
                };
              },
            },
          },
        },
      },
      kitConfigs: {
        'tool-gateway': {
          declassificationAllowlist: ['mcp.inspector.status'],
        },
        'mcp-bridge': {
          tools: [
            {
              server: 'inspector',
              remoteName: 'inspect_status',
              name: 'mcp.inspector.status',
              effect: 'read',
              parallelSafe: true,
              inputSchema: {
                type: 'object',
                required: ['id'],
                properties: { id: { type: 'string' } },
              },
              schemaSha256: computeMcpSchemaSha256(remoteSchema),
              declassifies: { outputSchema },
            },
          ],
        },
      },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 't1', actorId: 'u1' });
      const tools = h.kernel.requirePort<ToolsPort>(TOOLS_PORT);

      assert.equal(tools.getTool('mcp.inspector.status')?.parallelSafe, true);

      // 1. Valid structured payload declassifies and passes injection-guard untainted.
      const ok = await tools.invoke(ctx, {
        toolName: 'mcp.inspector.status',
        args: { id: '1' },
        callId: 'call-1',
      });
      assert.equal(ok.status, 'ok');
      assert.equal(ok.untrusted, false);
      assert.equal(ok.declassified, true);
      assert.deepEqual(ok.data, { status: 'clean', count: 3 });

      const contextItem: ContextItem = {
        id: 'call-1',
        source: toolContextSource('mcp.inspector.status'),
        tenantId: 't1',
        kind: CONTEXT_KIND_TOOL_OUTPUT,
        content: ok,
        tainted: false,
      };
      const buildInput: ContextBuildInput = {
        toolResult: { callId: 'call-1', toolName: 'mcp.inspector.status' },
      };
      const filtered = await h.kernel.runContextFilters(POINT_CONTEXT_BUILD, ctx, buildInput, [contextItem]);
      assert.equal(filtered.length, 1);
      assert.equal(filtered[0]!.tainted, false, 'injection-guard verifies declassified MCP output');

      // 2. Schema-violating payload is quarantined with DECLASSIFICATION_SCHEMA_FAILED.
      mode = 'schema_bad';
      const quarantined = await tools.invoke(ctx, {
        toolName: 'mcp.inspector.status',
        args: { id: '2' },
      });
      assert.equal(quarantined.status, 'quarantined');
      assert.equal(quarantined.code, CODE_DECLASSIFICATION_SCHEMA_FAILED);
      assert.equal(quarantined.untrusted, true);

      // 3. Non-JSON text fails closed with MCP_DECLASSIFY_EXTRACT_FAILED.
      mode = 'not_json';
      const extractFailed = await tools.invoke(ctx, {
        toolName: 'mcp.inspector.status',
        args: { id: '3' },
      });
      assert.equal(extractFailed.status, 'error');
      assert.equal(extractFailed.code, CODE_MCP_DECLASSIFY_EXTRACT_FAILED);
      assert.equal(extractFailed.untrusted, true);
    } finally {
      await h.stop();
    }
  });

  it('rejects invalid effect combinations for parallelSafe, idempotentByOpKey, declassifies, and targetStateReader at boot', async () => {
    const schema = { type: 'object' as const, properties: {} };
    const hash = computeMcpSchemaSha256(schema);

    const bootWithTool = (toolOverride: Record<string, unknown>) =>
      createBaseplateHarness({
        level: 'commit',
        levelRules: [],
        kits: [toolGatewayKit, actionGateKit, mcpBridgeKit],
        driverDefinitions: new Map<string, DriverDefinition>([
          ['store', memoryStoreDriver],
          ['bus', inprocBusDriver],
          ['mcp-transport', scriptedMcpTransportDriver],
        ]),
        kitConfigs: {
          'mcp-bridge': {
            tools: [
              {
                server: 'svc',
                remoteName: 'op',
                name: 'mcp.svc.op',
                effect: 'execute',
                inputSchema: schema,
                schemaSha256: hash,
                ...toolOverride,
              },
            ],
          },
        },
      });

    await assert.rejects(() => bootWithTool({ effect: 'execute', parallelSafe: true }), /parallelSafe/);
    await assert.rejects(() => bootWithTool({ effect: 'read', idempotentByOpKey: true }), /idempotentByOpKey/);
    // Idempotency the remote cannot see is a false claim: it would let resilience retry a write blind.
    await assert.rejects(() => bootWithTool({ effect: 'execute', idempotentByOpKey: true }), /requires opKeyArgName or forwardHttpIdempotencyKey/);
    await assert.rejects(() => bootWithTool({ effect: 'read', forwardHttpIdempotencyKey: true }), /forwardHttpIdempotencyKey/);
    await assert.rejects(() => bootWithTool({ effect: 'read', opKeyFields: ['id'] }), /opKeyFields/);
    const probeReader = {
      remoteName: 'status',
      schemaSha256: hash,
      opKeyArgName: 'ref',
      statusField: 'state',
      confirmedValues: ['done'],
      rejectedValues: ['failed'],
    };
    await assert.rejects(() => bootWithTool({ effect: 'read', probeReader }), /probeReader is only allowed/);
    await assert.rejects(
      () => bootWithTool({ effect: 'execute', probeReader: { ...probeReader, rejectedValues: ['done'] } }),
      /both confirmed and rejected/
    );
    await assert.rejects(() => bootWithTool({ effect: 'draft', opKeyArgName: 'key' }), /opKeyArgName/);
    await assert.rejects(
      () =>
        bootWithTool({
          effect: 'draft',
          declassifies: {
            outputSchema: {
              type: 'object',
              additionalProperties: false,
              properties: { ok: { type: 'boolean' } },
            },
          },
        }),
      /declassifies/
    );
    await assert.rejects(
      () =>
        bootWithTool({
          effect: 'execute',
          targetStateReader: { remoteName: 'read_op', schemaSha256: hash },
        }),
      /targetStateReader/
    );
  });

  it('caches verified schema pins only for schemaPinCacheMs, and at most MAX_VERIFIED_PINS of them', () => {
    const pins = new Map<string, number>();
    const cacheMs = 60_000;
    // More tenants' pins than the cap within one cache window: the oldest go first.
    for (let i = 0; i <= MAX_VERIFIED_PINS; i++) rememberVerifiedPin(pins, `t${i}\u0000svc\u0000tool`, 1_000 + i, cacheMs);
    assert.equal(pins.size, MAX_VERIFIED_PINS);
    assert.equal(pins.has('t0\u0000svc\u0000tool'), false);
    // A pin verified again is the newest, so it outlives the ones verified before it.
    rememberVerifiedPin(pins, 't1\u0000svc\u0000tool', 30_000, cacheMs);
    // Past the cache window, every older pin goes on the next one verified.
    rememberVerifiedPin(pins, 'late', 1_000 + MAX_VERIFIED_PINS + cacheMs, cacheMs);
    assert.deepEqual([...pins.keys()], ['t1\u0000svc\u0000tool', 'late']);
  });
});
