import { SECRETS_PORT, type SecretsPort } from '@neusym/contract-secrets';
import {
  CODE_ACTION_DENIED,
  CODE_TARGET_STATE_ARGS_REDACTED,
  CODE_TARGET_STATE_READ_DENIED,
  CODE_TOOL_ALREADY_REGISTERED,
  EVENT_ACTION_COMPLETED,
  type ActionCompletedPayload,
  type ToolInvocationRequest,
  type ToolInvocationResult,
  type ToolsPort,
} from '@neusym/contract-tools';
import {
  normalizeFailureText,
  sha256Hex,
  stableJson,
  StoreError,
  validateJsonValue,
  type JsonSchema,
  type RuntimeContext,
} from '@neusym/sdk';
import { TOOL_CALL_SPAN, TOOL_GATEWAY_KIT } from './constants.js';
import { deepFreeze, describeTool, redactedError, redactedTargetKeys } from './helpers.js';
import { invokeTool, probeRegisteredTool, readsTargetState, readTarget } from './invoke.js';
import { precheckTargetRead } from './precheck.js';
import type { ToolGatewayRuntime } from './types.js';
import { assertValidToolDefinition } from './validation.js';

export function createToolsPort(rt: ToolGatewayRuntime): ToolsPort {
  const { handles, registry } = rt;
  const toolsPort: ToolsPort = {
    registerTool(tool) {
      // The kit registering, as the kernel names it (none for the host's own call), read at the start.
      const registeredBy = handles.callerKitId();
      assertValidToolDefinition(tool);
      const held = registry.get(tool.name);
      if (held) {
        // A second registration could silently swap a tool's effect or implementation, so a name stays
        // with whoever registered it first, and the refusal says who that is.
        const holder = held.descriptor.registeredBy;
        throw Object.assign(
          new Error(`Tool "${tool.name}" is already registered, by ${holder === undefined ? 'the host' : `kit "${holder}"`}.`),
          { code: CODE_TOOL_ALREADY_REGISTERED }
        );
      }
      registry.set(tool.name, {
        descriptor: describeTool(tool, registeredBy),
        execute: tool.execute.bind(tool),
        ...(typeof tool.readTargetState === 'function' ? { readTargetState: tool.readTargetState.bind(tool) } : {}),
        ...(typeof tool.probeOperation === 'function' ? { probeOperation: tool.probeOperation.bind(tool) } : {}),
      });
    },
    listTools() {
      return [...registry.values()].map((r) => r.descriptor);
    },
    getTool(name) {
      return registry.get(name)?.descriptor;
    },
    async readTargetState(ctx, toolName, args) {
      const registered = registry.get(toolName);
      if (!registered || validateJsonValue(registered.descriptor.inputSchema as unknown as JsonSchema, args).length > 0) {
        return undefined;
      }
      // An approval's stored arguments have leased secret values redacted: reading with them would
      // look at another target (or none) and report its state as the one the call would change.
      const redacted = readsTargetState(registered, ctx) ? redactedTargetKeys(registered.descriptor, args) : [];
      if (redacted.length > 0) {
        throw Object.assign(
          new Error(
            `The target of "${toolName}" cannot be read from these arguments: ${redacted.join(', ')} hold a redacted value${
              registered.descriptor.targetStateKeyFields === undefined
                ? ' (the tool declares no targetStateKeyFields, so every argument must be intact)'
                : ''
            }.`
          ),
          { code: CODE_TARGET_STATE_ARGS_REDACTED }
        );
      }
      // Reading the target leases the tool's credential and reaches the live system, so it passes the
      // same authorization precheck `invoke` runs first: a kill switch, a revoked grant or a policy
      // denial stops it here too. The call it would serve is not authorized by this.
      if (readsTargetState(registered, ctx)) {
        const { descriptor } = registered;
        const denied = await precheckTargetRead(rt, ctx, {
          toolName: descriptor.name,
          effect: descriptor.effect,
          args: deepFreeze(structuredClone(args)),
          ...(descriptor.idempotentByOpKey === true ? { idempotentByOpKey: true } : {}),
        });
        if (denied) {
          throw Object.assign(
            new Error(`Reading the target of "${descriptor.name}" was denied: ${denied.reason ?? 'action.authorize denied it.'}`),
            {
              code: CODE_TARGET_STATE_READ_DENIED,
              guardCode: denied.code ?? CODE_ACTION_DENIED,
              ...(denied.decidedBy !== undefined ? { decidedBy: denied.decidedBy } : {}),
            }
          );
        }
      }
      const secrets = handles.getPort<SecretsPort>(SECRETS_PORT);
      let reading: Awaited<ReturnType<typeof readTarget>>;
      try {
        reading = await readTarget(rt, ctx, registered, args);
      } catch (err) {
        // A failed read's text comes from the external system and may echo the leased credential.
        throw redactedError(err, secrets ? (text) => secrets.redactText(ctx, text) : undefined);
      }
      if (!reading) return undefined;
      // The person deciding sees the state; leased secret values in it are redacted, the hash is not.
      return { state: secrets ? secrets.redactValue(ctx, reading.state) : reading.state, hash: reading.hash };
    },
    async probeOperation(ctx, toolName, input) {
      const registered = registry.get(toolName);
      return probeRegisteredTool(rt, ctx, registered, input);
    },
    invoke(ctx: RuntimeContext, request: ToolInvocationRequest): Promise<ToolInvocationResult> {
      return handles.withSpan(
        ctx,
        TOOL_CALL_SPAN,
        async (span) => {
          const startedMs = span.ctx.nowMs();
          const registered = registry.get(request.toolName);
          const result = await invokeTool(rt, span.ctx, registered, request);
          const effect = registered?.descriptor.effect;
          span.setAttributes({
            status: result.status,
            ...(effect !== undefined ? { effect } : {}),
            ...(result.code !== undefined ? { code: result.code } : {}),
            ...(result.decidedBy !== undefined ? { decidedBy: result.decidedBy } : {}),
            ...(result.declassified === true ? { declassified: true } : {}),
            ...(result.idempotentReplay === true ? { idempotentReplay: true } : {}),
          });
          // A pending approval is a pause, not a failure; every other refusal marks the span failed.
          if (result.status !== 'ok' && result.status !== 'require_approval') {
            span.setError(result.code ?? result.status);
          }

          // Every exit is recorded, so refused and failed calls are as visible as successful ones. A
          // failed call carries hashes of what was asked and why it failed, never the text itself.
          const failed = result.status !== 'ok' && result.status !== 'require_approval';
          const outcome: ActionCompletedPayload = {
            toolName: request.toolName,
            ...(effect !== undefined ? { effect } : {}),
            status: result.status,
            ...(result.code !== undefined ? { code: result.code } : {}),
            ...(result.decidedBy !== undefined ? { decidedBy: result.decidedBy } : {}),
            ...(request.callId !== undefined ? { callId: request.callId } : {}),
            ...(span.ctx.taskId !== undefined ? { taskId: span.ctx.taskId } : {}),
            ...(span.ctx.runId !== undefined ? { runId: span.ctx.runId } : {}),
            durationMs: Math.max(0, span.ctx.nowMs() - startedMs),
            ...(result.declassified === true ? { declassified: true } : {}),
            ...(result.idempotentReplay === true ? { idempotentReplay: true } : {}),
            ...(failed ? { argsHash: sha256Hex(stableJson(request.args ?? {})).slice(0, 16) } : {}),
            ...(failed && result.reason !== undefined
              ? { reasonHash: sha256Hex(normalizeFailureText(result.reason)).slice(0, 16) }
              : {}),
          };
          try {
            await handles.storeFor(span.ctx).commit({
              events: [
                {
                  type: EVENT_ACTION_COMPLETED,
                  source: TOOL_GATEWAY_KIT.id,
                  traceId: span.ctx.traceId,
                  payload: outcome,
                },
              ],
            });
          } catch (err) {
            // During store restore recovery mode normal event writes are blocked; return the
            // tool outcome (denied write or inspection read) without masking it.
            if (err instanceof StoreError && err.code === 'RESTORE_MODE_BLOCKED') {
              span.setAttributes({ outcomeRecorded: false });
            } else {
              throw err;
            }
          }
          return result;
        },
        { tool: request.toolName }
      );
    },
  };
  return toolsPort;
}
