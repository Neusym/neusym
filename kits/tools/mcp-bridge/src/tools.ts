import {
  CODE_MCP_TOOL_ERROR,
  computeMcpSchemaSha256,
  EVENT_MCP_SCHEMA_DRIFT,
  MCP_TRANSPORT_PORT,
  type McpSchemaDriftPayload,
  type McpTransportDriver,
} from '@neusym/contract-mcp-transport';
import { TOOLS_PORT, type ToolsPort } from '@neusym/contract-tools';
import type { KitDriverPort, RuntimeContext } from '@neusym/sdk';
import { MCP_BRIDGE_KIT } from './constants.js';
import {
  driftError,
  extractDeclassifiedObject,
  extractMcpErrorSummary,
  mapReaderArgs,
  notStarted,
  parseTargetStatePayload,
  probeOutcomeOf,
  rememberVerifiedPin,
} from './helpers.js';
import type { McpBridgeRuntime } from './types.js';

/** Registers every configured remote tool on tools@1, each call checked against its pinned schema. */
export function registerBridgedTools(rt: McpBridgeRuntime): void {
  const { handles, configuredTools, defaultTimeoutMs, schemaPinCacheMs, verifiedPins } = rt;
  const tools = handles.requirePort<ToolsPort>(TOOLS_PORT);
  const transport = handles.requirePort<KitDriverPort<McpTransportDriver>>(MCP_TRANSPORT_PORT);

  const verifyRemoteSchemaPin = async (
    ctx: RuntimeContext,
    server: string,
    remoteName: string,
    expectedSha256: string
  ): Promise<void> => {
    const pinKey = `${ctx.tenantId}\u0000${server}\u0000${remoteName}\u0000${expectedSha256}`;
    const nowMs = ctx.nowMs();
    const cachedAt = verifiedPins.get(pinKey);
    const cacheFresh =
      schemaPinCacheMs > 0 &&
      cachedAt !== undefined &&
      nowMs >= cachedAt &&
      nowMs - cachedAt < schemaPinCacheMs;

    if (cacheFresh) return;

    let listed;
    try {
      listed = await transport.listTools(ctx, {
        tenantId: ctx.tenantId,
        server,
      });
    } catch (err) {
      throw notStarted(err);
    }
    const emitDrift = async (
      reason: McpSchemaDriftPayload['reason'],
      actualSha256?: string
    ): Promise<void> => {
      const payload: McpSchemaDriftPayload = {
        server,
        remoteName,
        expectedSha256,
        ...(actualSha256 !== undefined ? { actualSha256 } : {}),
        reason,
      };
      await handles
        .storeFor(ctx)
        .commit({
          events: [
            {
              type: EVENT_MCP_SCHEMA_DRIFT,
              source: MCP_BRIDGE_KIT.id,
              traceId: ctx.traceId,
              payload,
            },
          ],
        })
        .catch(() => undefined);
    };

    const remote = listed.find((t) => t.name === remoteName);
    if (!remote) {
      verifiedPins.delete(pinKey);
      await emitDrift('tool_missing');
      throw driftError(`MCP tool "${remoteName}" was not advertised by server "${server}".`);
    }
    // Recompute canonical SHA-256 directly from the remote schema; never trust a driver-claimed hash alone.
    const computedSha256 = computeMcpSchemaSha256(remote.inputSchema);
    if (computedSha256 !== expectedSha256) {
      verifiedPins.delete(pinKey);
      await emitDrift('schema_changed', computedSha256);
      throw driftError(
        `MCP schema drift detected for "${server}/${remoteName}": expected ${expectedSha256}, computed ${computedSha256} from remote schema.`
      );
    }
    if (remote.schemaSha256.toLowerCase() !== computedSha256) {
      verifiedPins.delete(pinKey);
      await emitDrift('driver_hash_mismatch', computedSha256);
      throw driftError(
        `MCP schema hash mismatch for "${server}/${remoteName}": driver reported ${remote.schemaSha256}, remote schema hashes to ${computedSha256}.`
      );
    }
    if (schemaPinCacheMs > 0) {
      rememberVerifiedPin(verifiedPins, pinKey, nowMs, schemaPinCacheMs);
    }
  };

  for (const entry of configuredTools) {
    const reader = entry.targetStateReader;
    const probe = entry.probeReader;
    tools.registerTool({
      name: entry.name,
      description: entry.description ?? `MCP tool "${entry.remoteName}" on server "${entry.server}".`,
      effect: entry.effect,
      inputSchema: entry.inputSchema,
      ...(entry.parallelSafe === true ? { parallelSafe: true } : {}),
      ...(entry.idempotentByOpKey === true ? { idempotentByOpKey: true } : {}),
      ...(entry.opKeyFields !== undefined ? { opKeyFields: entry.opKeyFields } : {}),
      ...(entry.declassifies !== undefined
        ? { declassifies: { outputSchema: entry.declassifies.outputSchema } }
        : {}),
      ...(reader !== undefined
        ? {
            async readTargetState(args, env) {
              const readerServer = reader.server ?? entry.server;
              await verifyRemoteSchemaPin(
                env.ctx,
                readerServer,
                reader.remoteName,
                reader.schemaSha256
              );
              const readerArgs = mapReaderArgs(args, reader.argMap);
              const result = await transport.callTool(env.ctx, {
                tenantId: env.ctx.tenantId,
                server: readerServer,
                name: reader.remoteName,
                args: readerArgs,
                timeoutMs: reader.timeoutMs ?? entry.timeoutMs ?? defaultTimeoutMs,
              });
              if (result.isError) {
                const summary = extractMcpErrorSummary(result.content, readerServer, reader.remoteName);
                throw Object.assign(new Error(summary), { code: CODE_MCP_TOOL_ERROR, retryable: false });
              }
              return parseTargetStatePayload(result.content);
            },
          }
        : {}),
      ...(probe !== undefined
        ? {
            // Settles an UNKNOWN write: asks the remote for the outcome under the operation key.
            async probeOperation(input, env) {
              const probeServer = probe.server ?? entry.server;
              await verifyRemoteSchemaPin(env.ctx, probeServer, probe.remoteName, probe.schemaSha256);
              const result = await transport.callTool(env.ctx, {
                tenantId: env.ctx.tenantId,
                server: probeServer,
                name: probe.remoteName,
                args: { ...(probe.argMap ? mapReaderArgs(input.args, probe.argMap) : {}), [probe.opKeyArgName]: input.opKey },
                timeoutMs: probe.timeoutMs ?? entry.timeoutMs ?? defaultTimeoutMs,
              });
              if (result.isError) {
                const summary = extractMcpErrorSummary(result.content, probeServer, probe.remoteName);
                throw Object.assign(new Error(summary), { code: CODE_MCP_TOOL_ERROR, retryable: false });
              }
              return probeOutcomeOf(parseTargetStatePayload(result.content), probe);
            },
          }
        : {}),
      async execute(args, env) {
        await verifyRemoteSchemaPin(env.ctx, entry.server, entry.remoteName, entry.schemaSha256);

        const callArgs =
          entry.opKeyArgName !== undefined && env.opKey !== undefined
            ? { ...args, [entry.opKeyArgName]: env.opKey }
            : args;

        const result = await transport.callTool(env.ctx, {
          tenantId: env.ctx.tenantId,
          server: entry.server,
          name: entry.remoteName,
          args: callArgs,
          timeoutMs: entry.timeoutMs ?? defaultTimeoutMs,
          ...(entry.forwardHttpIdempotencyKey === true && env.opKey !== undefined ? { idempotencyKey: env.opKey } : {}),
        });

        if (result.isError) {
          const summary = extractMcpErrorSummary(result.content, entry.server, entry.remoteName);
          // The remote server answered: `isError` is its verdict, not a transport failure, so
          // repeating the call is not a retry (resilience) but a decision for reconciliation.
          throw Object.assign(new Error(summary), {
            code: CODE_MCP_TOOL_ERROR,
            retryable: false,
            ...(entry.isErrorOutcome === 'rejected' ? { outcome: 'rejected' as const } : {}),
          });
        }

        if (entry.declassifies !== undefined) {
          const extracted = extractDeclassifiedObject(
            result.content,
            entry.declassifies.parseTextJson !== false,
            entry.name
          );
          return { data: extracted };
        }

        // Leave `untrusted` unset so tool-gateway defaults external MCP output to untrusted.
        return {
          data: {
            content: [...result.content],
            isError: false,
          },
        };
      },
    });
  }
}
