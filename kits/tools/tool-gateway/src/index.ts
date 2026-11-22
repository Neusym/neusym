import { SECRETS_CONTRACT, SECRETS_PORT, type SecretsPort } from '@nsym/contract-secrets';
import {
  EVENT_ACTION_COMPLETED,
  POINT_ACTION_AUTHORIZE,
  POINT_ACTION_EXECUTE,
  TOOLS_CONTRACT,
  TOOLS_EVENTS,
  TOOLS_POINTS,
  TOOLS_PORT,
  type ActionCompletedPayload,
  type ActionExecuteOutput,
  type ToolDefinition,
  type ToolDescriptor,
  type ToolInvocationRequest,
  type ToolInvocationResult,
  type ToolsPort,
} from '@nsym/contract-tools';
import {
  findUnsupportedJsonSchema,
  validateJsonValue,
  type ActionProposal,
  type JsonSchema,
  type KitDefinition,
  type KitManifest,
  type RuntimeContext,
} from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const TOOL_GATEWAY_KIT: KitManifest = kitJson as KitManifest;

/** The span around one tool invocation (validation, authorization, execution, data contract). */
const TOOL_CALL_SPAN = 'tool.call';

const TOOL_EFFECTS: ReadonlySet<string> = new Set(['read', 'draft', 'execute', 'commit']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Rejects a malformed tool definition at registration. The declared `effect` is what the level
 * ceiling is checked against, so it must be one of the four known effects before the tool exists.
 */
function assertValidToolDefinition(tool: ToolDefinition): void {
  if (!isPlainObject(tool) || typeof tool.name !== 'string' || tool.name.length === 0) {
    throw new Error('Tool definition must have a non-empty "name".');
  }
  if (!TOOL_EFFECTS.has(tool.effect)) {
    throw new Error(
      `Tool "${tool.name}" declares unknown effect "${String(tool.effect)}" (expected read, draft, execute or commit).`
    );
  }
  if (
    !isPlainObject(tool.inputSchema) ||
    tool.inputSchema.type !== 'object' ||
    !isPlainObject(tool.inputSchema.properties)
  ) {
    throw new Error(`Tool "${tool.name}" must declare an object inputSchema with "properties".`);
  }
  // Arguments are checked with the SDK's JSON-schema validator; a keyword it cannot enforce would be
  // skipped silently, so such a schema is refused here instead.
  const unsupported = findUnsupportedJsonSchema(tool.inputSchema);
  if (unsupported.length > 0) {
    throw new Error(`Tool "${tool.name}" inputSchema cannot be enforced: ${unsupported.join(' ')}`);
  }
  const fields = tool.dataContract?.evidenceFields;
  if (fields !== undefined && (
    !Array.isArray(fields) || fields.length === 0 ||
    fields.some((field) => typeof field !== 'string' || field.length === 0) ||
    new Set(fields).size !== fields.length
  )) {
    throw new Error(`Tool "${tool.name}" dataContract.evidenceFields must list distinct non-empty field names.`);
  }
  if (typeof tool.execute !== 'function') {
    throw new Error(`Tool "${tool.name}" must implement execute().`);
  }
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}

/** A registered tool: the public, frozen description and the implementation only `invoke` calls. */
interface RegisteredTool {
  readonly descriptor: ToolDescriptor;
  readonly execute: ToolDefinition['execute'];
}

/**
 * Copies everything but `execute` into a frozen descriptor. Validation reads this copy, so neither
 * a caller holding a descriptor nor the registrant mutating its original object can change it.
 */
function describeTool(tool: ToolDefinition): ToolDescriptor {
  const descriptor: ToolDescriptor = {
    name: tool.name,
    description: tool.description,
    effect: tool.effect,
    inputSchema: structuredClone(tool.inputSchema),
    ...(tool.dataContract ? { dataContract: structuredClone(tool.dataContract) } : {}),
    ...(tool.credentialTarget ? { credentialTarget: tool.credentialTarget } : {}),
  };
  return deepFreeze(descriptor);
}

export const toolGatewayKit: KitDefinition = {
  manifest: TOOL_GATEWAY_KIT,
  contracts: {
    ports: [TOOLS_CONTRACT, SECRETS_CONTRACT],
    points: TOOLS_POINTS,
    events: TOOLS_EVENTS,
  },
  create(handles, config) {
    const enforceFreshness = config.enforceDataContractFreshness as boolean;
    const registry = new Map<string, RegisteredTool>();

    const toolsPort: ToolsPort = {
      registerTool(tool) {
        assertValidToolDefinition(tool);
        if (registry.has(tool.name)) {
          // A second registration could silently swap a tool's effect or implementation.
          throw new Error(`Tool "${tool.name}" is already registered.`);
        }
        registry.set(tool.name, { descriptor: describeTool(tool), execute: tool.execute.bind(tool) });
      },
      listTools() {
        return [...registry.values()].map((r) => r.descriptor);
      },
      getTool(name) {
        return registry.get(name)?.descriptor;
      },
      invoke(ctx: RuntimeContext, request: ToolInvocationRequest): Promise<ToolInvocationResult> {
        return handles.withSpan(
          ctx,
          TOOL_CALL_SPAN,
          async (span) => {
            const startedMs = span.ctx.nowMs();
            const registered = registry.get(request.toolName);
            const result = await invokeTool(span.ctx, registered, request);
            const effect = registered?.descriptor.effect;
            span.setAttributes({
              status: result.status,
              ...(effect !== undefined ? { effect } : {}),
              ...(result.code !== undefined ? { code: result.code } : {}),
              ...(result.decidedBy !== undefined ? { decidedBy: result.decidedBy } : {}),
            });
            // A pending approval is a pause, not a failure; every other refusal marks the span failed.
            if (result.status !== 'ok' && result.status !== 'require_approval') {
              span.setError(result.code ?? result.status);
            }

            // Every exit is recorded, so refused and failed calls are as visible as successful ones.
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
            };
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
            return result;
          },
          { tool: request.toolName }
        );
      },
    };

    /** Validates, authorizes and executes one tool call; never publishes (see `invoke`). */
    const invokeTool = async (
      ctx: RuntimeContext,
      registered: RegisteredTool | undefined,
      request: ToolInvocationRequest
    ): Promise<ToolInvocationResult> => {
        const tool = registered?.descriptor;
        if (!registered || !tool) {
          return {
            status: 'invalid_args',
            code: 'UNKNOWN_TOOL',
            reason: `Unknown tool "${request.toolName}".`,
          };
        }

        // 1. Validate malformed tool arguments BEFORE authorization or execution (v5-25)
        const argErrors = validateJsonValue(tool.inputSchema as unknown as JsonSchema, request.args);
        if (argErrors.length > 0) {
          return {
            status: 'invalid_args',
            code: 'INVALID_TOOL_ARGS',
            reason: argErrors.join(' '),
          };
        }

        // 2. Run 2-phase action.authorize guards (level ceiling, taint guard, tenant scope, budget, etc.)
        const proposal: ActionProposal = {
          toolName: tool.name,
          effect: tool.effect,
          args: request.args,
          opKey: request.opKey,
          goalId: request.goalId,
          goalRevision: request.goalRevision,
          tainted: request.tainted,
        };
        const auth = await handles.runGuards(POINT_ACTION_AUTHORIZE, ctx, proposal);
        if (auth.decision === 'deny') {
          return {
            status: 'denied',
            code: auth.code ?? 'ACTION_DENIED',
            reason: auth.reason,
            ...(auth.decidedBy !== undefined ? { decidedBy: auth.decidedBy } : {}),
          };
        }
        if (auth.decision === 'require_approval') {
          return {
            status: 'require_approval',
            code: auth.code ?? 'APPROVAL_REQUIRED',
            reason: auth.reason,
            ...(auth.decidedBy !== undefined ? { decidedBy: auth.decidedBy } : {}),
          };
        }

        // 3. Execute mediated through `action.execute` intercepts with short-lived credential lease
        const secrets = handles.getPort<SecretsPort>(SECRETS_PORT);
        try {
          const rawResult = await handles.runIntercepts<ActionProposal, ActionExecuteOutput>(
            POINT_ACTION_EXECUTE,
            ctx,
            proposal,
            async (execCtx) => {
              let secretValue: string | undefined;
              if (tool.credentialTarget) {
                if (!secrets) {
                  throw new Error(`Tool "${tool.name}" requires ${SECRETS_PORT} for "${tool.credentialTarget}".`);
                }
                const lease = await secrets.leaseForTarget(execCtx, tool.credentialTarget);
                secretValue = lease.secretValue;
              }
              return registered.execute(request.args, { ctx: execCtx, secretValue });
            }
          );

          // 4. Enforce R1 data contract (shape, freshness & required fields) (v5-32)
          if (!isPlainObject(rawResult) || !isPlainObject(rawResult.data)) {
            return {
              status: 'quarantined',
              code: 'CONTRACT_BREAKING_PAYLOAD',
              reason: 'Connector payload must be an object with an object "data" field.',
            };
          }
          if (tool.dataContract) {
            if (enforceFreshness && tool.dataContract.maxAgeMs !== undefined) {
              // A freshness contract cannot be checked without a timestamp: missing means not fresh.
              if (typeof rawResult.fetchedAtMs !== 'number' || !Number.isFinite(rawResult.fetchedAtMs)) {
                return {
                  status: 'quarantined',
                  code: 'MISSING_FETCH_TIMESTAMP',
                  reason: `Connector payload carries no "fetchedAtMs" but the tool declares maxAgeMs ${tool.dataContract.maxAgeMs}ms.`,
                };
              }
              const ageMs = ctx.nowMs() - rawResult.fetchedAtMs;
              if (ageMs > tool.dataContract.maxAgeMs) {
                return {
                  status: 'quarantined',
                  code: 'STALE_CONNECTOR_PAYLOAD',
                  reason: `Connector payload age ${ageMs}ms exceeds maxAgeMs ${tool.dataContract.maxAgeMs}ms.`,
                };
              }
            }
            for (const reqField of tool.dataContract.requiredFields ?? []) {
              if (!Object.hasOwn(rawResult.data, reqField) || rawResult.data[reqField] === undefined) {
                return {
                  status: 'quarantined',
                  code: 'CONTRACT_BREAKING_PAYLOAD',
                  reason: `Connector payload missing required field "${reqField}".`,
                };
              }
            }
          }

          // 5. Scrub any accidental leased secret echo before returning to model or traces (v5-30)
          const safeData = secrets ? secrets.redactValue(ctx, rawResult.data) : rawResult.data;

          const fetchedAtMs =
            typeof rawResult.fetchedAtMs === 'number' && Number.isFinite(rawResult.fetchedAtMs)
              ? rawResult.fetchedAtMs
              : undefined;
          return {
            status: 'ok',
            data: safeData,
            ...(fetchedAtMs !== undefined ? { fetchedAtMs } : {}),
            // Fails safe: connector content is untrusted unless the connector says otherwise.
            untrusted: rawResult.untrusted !== false,
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const safeMsg = secrets ? secrets.redactText(ctx, msg) : msg;
          return {
            status: 'error',
            code: 'TOOL_EXECUTION_ERROR',
            reason: safeMsg,
            // The error text comes from the connector, so it is connector-controlled content.
            untrusted: true,
          };
        }
    };

    return {
      ports: { [TOOLS_PORT]: toolsPort },
    };
  },
};

export function createToolGatewayKit(): KitDefinition {
  return toolGatewayKit;
}

export default toolGatewayKit;
