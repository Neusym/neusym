import {
  APPROVAL_SIGNAL_KIND,
  APPROVALS_CONTRACT,
  APPROVALS_PORT,
  type ApprovalsPort,
} from '@nsym/contract-approvals';
import { SECRETS_CONTRACT, SECRETS_PORT, type SecretsPort } from '@nsym/contract-secrets';
import {
  ACTION_OUTCOME_NOT_STARTED,
  CODE_DECLASSIFICATION_SCHEMA_FAILED,
  EVENT_ACTION_COMPLETED,
  POINT_ACTION_AUTHORIZE,
  POINT_ACTION_EXECUTE,
  TOOLS_CONTRACT,
  TOOLS_EVENTS,
  TOOLS_POINTS,
  TOOLS_PORT,
  findDisallowedDeclassifiedContent,
  findUnsafeDeclassificationSchema,
  type ActionCompletedPayload,
  type ActionExecuteOutput,
  type ToolDefinition,
  type ToolDescriptor,
  type ToolInvocationRequest,
  type ToolInvocationResult,
  type ToolsPort,
} from '@nsym/contract-tools';
import {
  StoreError,
  findUnsupportedJsonSchema,
  sha256Hex,
  stableJson,
  validateJsonValue,
  type ActionProposal,
  type JsonSchema,
  type KitDefinition,
  type KitManifest,
  type RuntimeContext,
} from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

/**
 * A refusal raised before the tool was called: nothing happened, so a stage before this one (a
 * write-ahead operation journal) forgets the attempt instead of recording an unknown outcome that
 * would lock its operation key. The message and code are kept.
 */
function notStarted(err: unknown): Error {
  const message = err instanceof Error ? err.message : String(err);
  const code =
    err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : undefined;
  return Object.assign(new Error(message, { cause: err }), {
    ...(code !== undefined ? { code } : {}),
    outcome: ACTION_OUTCOME_NOT_STARTED,
  });
}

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
  if (tool.dataContract !== undefined) {
    if (!isPlainObject(tool.dataContract)) {
      throw new Error(`Tool "${tool.name}" dataContract must be an object.`);
    }
    if (
      tool.dataContract.maxAgeMs !== undefined &&
      (typeof tool.dataContract.maxAgeMs !== 'number' || !Number.isFinite(tool.dataContract.maxAgeMs) || tool.dataContract.maxAgeMs < 0)
    ) {
      throw new Error(`Tool "${tool.name}" dataContract.maxAgeMs must be a finite non-negative number.`);
    }
    if (
      tool.dataContract.requiredFields !== undefined &&
      (!Array.isArray(tool.dataContract.requiredFields) ||
        tool.dataContract.requiredFields.some((f) => typeof f !== 'string' || f.length === 0))
    ) {
      throw new Error(`Tool "${tool.name}" dataContract.requiredFields must be an array of non-empty strings.`);
    }
  }
  const fields = tool.dataContract?.evidenceFields;
  if (fields !== undefined && (
    !Array.isArray(fields) || fields.length === 0 ||
    fields.some((field) => typeof field !== 'string' || field.length === 0) ||
    new Set(fields).size !== fields.length
  )) {
    throw new Error(`Tool "${tool.name}" dataContract.evidenceFields must list distinct non-empty field names.`);
  }
  if (tool.idempotentByOpKey !== undefined && typeof tool.idempotentByOpKey !== 'boolean') {
    throw new Error(`Tool "${tool.name}" idempotentByOpKey must be a boolean.`);
  }
  if (tool.parallelSafe !== undefined) {
    if (tool.parallelSafe !== true) {
      throw new Error(`Tool "${tool.name}" parallelSafe must be true when set.`);
    }
    if (tool.effect !== 'read') {
      throw new Error(`Tool "${tool.name}" may only set parallelSafe on read-effect tools.`);
    }
  }
  if (tool.declassifies !== undefined) {
    if (tool.effect !== 'read') {
      throw new Error(`Tool "${tool.name}" may only declare declassifies on read-effect tools.`);
    }
    if (!isPlainObject(tool.declassifies) || !isPlainObject(tool.declassifies.outputSchema)) {
      throw new Error(`Tool "${tool.name}" declassifies must declare an "outputSchema" object.`);
    }
    const unsafe = findUnsafeDeclassificationSchema(tool.declassifies.outputSchema);
    if (unsafe.length > 0) {
      throw new Error(`Tool "${tool.name}" declassifies.outputSchema is unsafe: ${unsafe.join(' ')}`);
    }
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
  readonly readTargetState?: NonNullable<ToolDefinition['readTargetState']>;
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
    ...(tool.idempotentByOpKey === true ? { idempotentByOpKey: true } : {}),
    ...(tool.parallelSafe === true ? { parallelSafe: true } : {}),
    ...(tool.declassifies ? { declassifies: structuredClone(tool.declassifies) } : {}),
    ...(typeof tool.readTargetState === 'function' ? { bindsTargetState: true } : {}),
  };
  return deepFreeze(descriptor);
}

export const toolGatewayKit: KitDefinition = {
  manifest: TOOL_GATEWAY_KIT,
  contracts: {
    ports: [TOOLS_CONTRACT, APPROVALS_CONTRACT, SECRETS_CONTRACT],
    points: TOOLS_POINTS,
    events: TOOLS_EVENTS,
  },
  create(handles, config) {
    const enforceFreshness = config.enforceDataContractFreshness as boolean;
    const maxClockSkewMs = config.maxClockSkewMs as number;
    const declassificationAllowlist = new Set<string>(
      (config.declassificationAllowlist as readonly string[] | undefined) ?? []
    );
    const maxDeclassifiedStringLength = (config.maxDeclassifiedStringLength as number | undefined) ?? 256;
    const maxDeclassifiedBytes = (config.maxDeclassifiedBytes as number | undefined) ?? 8192;
    const registry = new Map<string, RegisteredTool>();

    const toolsPort: ToolsPort = {
      registerTool(tool) {
        assertValidToolDefinition(tool);
        if (registry.has(tool.name)) {
          // A second registration could silently swap a tool's effect or implementation.
          throw new Error(`Tool "${tool.name}" is already registered.`);
        }
        registry.set(tool.name, {
          descriptor: describeTool(tool),
          execute: tool.execute.bind(tool),
          ...(typeof tool.readTargetState === 'function' ? { readTargetState: tool.readTargetState.bind(tool) } : {}),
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
        const reading = await readTarget(ctx, registered, args);
        if (!reading) return undefined;
        // The person deciding sees the state; leased secret values in it are redacted, the hash is not.
        const secrets = handles.getPort<SecretsPort>(SECRETS_PORT);
        return { state: secrets ? secrets.redactValue(ctx, reading.state) : reading.state, hash: reading.hash };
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
              ...(result.declassified === true ? { declassified: true } : {}),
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
              ...(result.declassified === true ? { declassified: true } : {}),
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

    /**
     * A commit that needs approval gets a request a person can decide, and the result names it as
     * what to wait for. Only for commit tools (what approvals@1 decides), only for live work (a replay
     * or a simulation never asks a person), and only when an approvals@1 provider is bound. A call
     * refused again for the same reason gets the same request back (`ensureApproval`).
     */
    /**
     * Reads the current state of what a commit tool's call would change, and its digest. Only for
     * commit tools that can read it, and only in live work: a replay or a simulation never reaches the
     * system the tool acts on. The credential the tool declares is leased for the read and released
     * after it, like any call's.
     */
    const readTarget = async (
      ctx: RuntimeContext,
      registered: RegisteredTool,
      args: Record<string, unknown>,
      callId?: string
    ): Promise<{ state: unknown; hash: string } | undefined> => {
      if (
        !registered.readTargetState ||
        (registered.descriptor.effect !== 'commit' && registered.descriptor.effect !== 'execute') ||
        (ctx.mode ?? 'live') !== 'live'
      ) {
        return undefined;
      }
      const secrets = handles.getPort<SecretsPort>(SECRETS_PORT);
      const credentialTarget = registered.descriptor.credentialTarget;
      if (credentialTarget && !secrets) {
        throw new Error(`Tool "${registered.descriptor.name}" requires ${SECRETS_PORT} for "${credentialTarget}".`);
      }
      const lease = credentialTarget ? await secrets!.leaseForTarget(ctx, credentialTarget) : undefined;
      try {
        const state = await registered.readTargetState(structuredClone(args), {
          ctx,
          ...(lease !== undefined ? { secretValue: lease.secretValue } : {}),
          ...(callId !== undefined ? { callId } : {}),
        });
        return { state, hash: sha256Hex(stableJson(state ?? null)) };
      } finally {
        if (lease !== undefined && secrets?.releaseLease !== undefined) {
          await secrets.releaseLease(ctx, lease.leaseId).catch(() => undefined);
        }
      }
    };

    const withApprovalWait = async (
      ctx: RuntimeContext,
      tool: ToolDescriptor,
      request: ToolInvocationRequest,
      refused: ToolInvocationResult,
      targetStateHash?: string
    ): Promise<ToolInvocationResult> => {
      const approvals = handles.getPort<ApprovalsPort>(APPROVALS_PORT);
      if (!approvals || tool.effect === 'read' || (ctx.mode ?? 'live') !== 'live') return refused;
      try {
        const approval = await approvals.ensureApproval(ctx, {
          toolName: tool.name,
          effect: tool.effect,
          args: request.args,
          ...(request.opKey !== undefined ? { opKey: request.opKey } : {}),
          ...(request.goalId !== undefined ? { goalId: request.goalId } : {}),
          ...(request.goalRevision !== undefined ? { goalRevision: request.goalRevision } : {}),
          ...(targetStateHash !== undefined ? { targetStateHash } : {}),
        });
        if (approval.status !== 'pending') return refused;
        return { ...refused, wait: { kind: APPROVAL_SIGNAL_KIND, ref: approval.id } };
      } catch (err) {
        // The call still needs approval but has no request to wait on (its goal is no longer active,
        // or it names a revision the goal has moved past): the refusal is final and says why.
        const secrets = handles.getPort<SecretsPort>(SECRETS_PORT);
        const raw = err instanceof Error ? err.message : String(err);
        const why = secrets ? secrets.redactText(ctx, raw) : raw;
        return { ...refused, reason: `${refused.reason ?? 'Approval required.'} No approval request could be opened: ${why}` };
      }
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
        // review #3: guards see one deeply frozen copy of the arguments, so no guard can change what
        // the others (or the tool) see, and what executes is compared against exactly this copy.
        const authorizedArgs = deepFreeze(structuredClone(request.args));
        const authorizedArgsJson = stableJson(authorizedArgs);
        const baseProposal: ActionProposal = {
          toolName: tool.name,
          effect: tool.effect,
          args: authorizedArgs,
          opKey: request.opKey,
          ...(tool.idempotentByOpKey === true ? { idempotentByOpKey: true } : {}),
          goalId: request.goalId,
          goalRevision: request.goalRevision,
          scopeId: request.scopeId,
          tainted: request.tainted,
          ...(request.callId !== undefined ? { callId: request.callId } : {}),
        };
        // A commit that can read its target is authorized for the state it finds now: an approval
        // given for another state does not answer it. Run a read-only authorization precheck FIRST
        // so level ceilings, kill switches, taint guards, revoked grants, budgets, and policy denials
        // block the call BEFORE any credential is leased or live external target read occurs.
        let targetStateHash: string | undefined;
        if (
          registered.readTargetState &&
          (tool.effect === 'commit' || tool.effect === 'execute') &&
          (ctx.mode ?? 'live') === 'live'
        ) {
          const precheck = await handles.runGuards(POINT_ACTION_AUTHORIZE, ctx, baseProposal, {
            dryRun: true,
            recordDeny: true,
          });
          if (precheck.decision === 'deny') {
            return {
              status: 'denied',
              code: precheck.code ?? 'ACTION_DENIED',
              reason: precheck.reason,
              ...(precheck.decidedBy !== undefined ? { decidedBy: precheck.decidedBy } : {}),
            };
          }
          try {
            targetStateHash = (await readTarget(ctx, registered, authorizedArgs as Record<string, unknown>, request.callId))?.hash;
          } catch (err) {
            const secrets = handles.getPort<SecretsPort>(SECRETS_PORT);
            const raw = err instanceof Error ? err.message : String(err);
            return {
              status: 'error',
              code: 'TARGET_STATE_UNREADABLE',
              reason: `The state of what "${tool.name}" would change could not be read: ${secrets ? secrets.redactText(ctx, raw) : raw}`,
            };
          }
        }
        const proposal: ActionProposal = {
          ...baseProposal,
          ...(targetStateHash !== undefined ? { targetStateHash } : {}),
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
          return withApprovalWait(
            ctx,
            tool,
            request,
            {
              status: 'require_approval',
              code: auth.code ?? 'APPROVAL_REQUIRED',
              reason: auth.reason,
              ...(auth.decidedBy !== undefined ? { decidedBy: auth.decidedBy } : {}),
            },
            targetStateHash
          );
        }

        // 3. Execute mediated through `action.execute` intercepts with short-lived credential lease
        const secrets = handles.getPort<SecretsPort>(SECRETS_PORT);
        try {
          const rawResult = await handles.runIntercepts<ActionProposal, ActionExecuteOutput>(
            POINT_ACTION_EXECUTE,
            ctx,
            proposal,
            async (execCtx, execInput) => {
              // What executes is exactly what was authorized: the same tool and effect, and the same
              // argument values (review #3). An intercept that wants different arguments must make
              // a new call, which is authorized on its own.
              // Every refusal before `registered.execute` is marked not started (see `notStarted`).
              if (execInput.toolName !== tool.name || execInput.effect !== tool.effect) {
                throw notStarted(
                  new Error(
                    `An action.execute intercept changed the call from "${tool.name}" (${tool.effect}) to "${String(execInput.toolName)}" (${String(execInput.effect)}); refused.`
                  )
                );
              }
              if (stableJson(execInput.args) !== authorizedArgsJson) {
                throw notStarted(
                  Object.assign(
                    new Error(
                      `An action.execute intercept changed the arguments of "${tool.name}" after they were authorized; refused.`
                    ),
                    { code: 'ACTION_ARGS_CHANGED' }
                  )
                );
              }
              let secretValue: string | undefined;
              let leaseId: string | undefined;
              if (tool.credentialTarget) {
                if (!secrets) {
                  throw notStarted(new Error(`Tool "${tool.name}" requires ${SECRETS_PORT} for "${tool.credentialTarget}".`));
                }
                try {
                  // A refused lease (VAULT_KEY_NOT_ALLOWED, an unknown target, an unreachable vault).
                  const lease = await secrets.leaseForTarget(execCtx, tool.credentialTarget);
                  secretValue = lease.secretValue;
                  leaseId = lease.leaseId;
                } catch (err) {
                  throw notStarted(err);
                }
              }
              try {
                // The tool gets its own copy: it may change it without touching the authorized one.
                return await registered.execute(structuredClone(authorizedArgs) as Record<string, unknown>, {
                  ctx: execCtx,
                  secretValue,
                  ...(request.callId !== undefined ? { callId: request.callId } : {}),
                  ...(request.opKey !== undefined ? { opKey: request.opKey } : {}),
                });
              } finally {
                // contract review #15: the credential was leased for this one call. A dynamic one is
                // revoked now instead of living out its lease. Failing to release never fails a call
                // that already ran: the lease still ends on its own.
                if (leaseId !== undefined && secrets?.releaseLease !== undefined) {
                  await secrets.releaseLease(execCtx, leaseId).catch(() => undefined);
                }
              }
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
              const rawAgeMs = ctx.nowMs() - rawResult.fetchedAtMs;
              // A timestamp slightly ahead is clock skew (an upstream server's clock, a stepped wall
              // clock) and counts as age 0; one further ahead than the tolerance cannot be trusted.
              if (rawAgeMs < -maxClockSkewMs) {
                return {
                  status: 'quarantined',
                  code: 'FUTURE_FETCH_TIMESTAMP',
                  reason: `Connector payload fetchedAtMs (${rawResult.fetchedAtMs}) is ${-rawAgeMs}ms in the future (now ${ctx.nowMs()}), beyond the ${maxClockSkewMs}ms clock-skew tolerance.`,
                };
              }
              const ageMs = Math.max(0, rawAgeMs);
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

          if (rawResult.wait !== undefined) {
            if (
              !isPlainObject(rawResult.wait) ||
              typeof rawResult.wait.kind !== 'string' ||
              rawResult.wait.kind.length === 0 ||
              typeof rawResult.wait.ref !== 'string' ||
              rawResult.wait.ref.length === 0
            ) {
              return {
                status: 'quarantined',
                code: 'CONTRACT_BREAKING_PAYLOAD',
                reason: 'Tool payload carried a malformed wait target: expected non-empty string "kind" and "ref".',
              };
            }
          }

          // 5. Scrub any accidental leased secret echo before returning to model or traces (v5-30)
          const safeData = secrets ? secrets.redactValue(ctx, rawResult.data) : rawResult.data;

          const fetchedAtMs =
            typeof rawResult.fetchedAtMs === 'number' && Number.isFinite(rawResult.fetchedAtMs)
              ? rawResult.fetchedAtMs
              : undefined;
          const wait =
            (ctx.mode ?? 'live') === 'live' && rawResult.wait !== undefined
              ? { kind: rawResult.wait.kind, ref: rawResult.wait.ref }
              : undefined;
          // 6. Enforce structured taint declassification if declared on this read tool.
          if (tool.declassifies !== undefined) {
            if (wait !== undefined) {
              // Waiting stubs carry no final extracted payload and cannot be declassified.
              return {
                status: 'ok',
                data: safeData,
                ...(fetchedAtMs !== undefined ? { fetchedAtMs } : {}),
                wait,
                untrusted: true,
              };
            }
            if (declassificationAllowlist.has(tool.name)) {
              const policyIssues = findUnsafeDeclassificationSchema(tool.declassifies.outputSchema, {
                maxStringLength: maxDeclassifiedStringLength,
              });
              const valueErrors =
                policyIssues.length > 0
                  ? policyIssues
                  : [
                      ...validateJsonValue(tool.declassifies.outputSchema, safeData),
                      ...findDisallowedDeclassifiedContent(safeData, maxDeclassifiedBytes),
                    ];
              if (valueErrors.length > 0) {
                return {
                  status: 'quarantined',
                  code: CODE_DECLASSIFICATION_SCHEMA_FAILED,
                  reason: `Tool "${tool.name}" declassification output failed validation: ${valueErrors.join(' ')}`,
                  untrusted: true,
                };
              }
              return {
                status: 'ok',
                data: safeData,
                ...(fetchedAtMs !== undefined ? { fetchedAtMs } : {}),
                untrusted: false,
                declassified: true,
              };
            }
            // A tool declaring `declassifies` processes untrusted external data: unless the
            // workspace explicitly allowlists it, its output fails safe as untrusted even if the
            // connector claimed `untrusted: false`.
            return {
              status: 'ok',
              data: safeData,
              ...(fetchedAtMs !== undefined ? { fetchedAtMs } : {}),
              untrusted: true,
            };
          }

          return {
            status: 'ok',
            data: safeData,
            ...(fetchedAtMs !== undefined ? { fetchedAtMs } : {}),
            ...(wait !== undefined ? { wait } : {}),
            // Fails safe: connector content is untrusted unless the connector says otherwise.
            untrusted: rawResult.untrusted !== false,
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const safeMsg = secrets ? secrets.redactText(ctx, msg) : msg;
          const errCode =
            err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string' && (err as { code: string }).code.length > 0
              ? (err as { code: string }).code
              : 'TOOL_EXECUTION_ERROR';
          return {
            status: 'error',
            code: errCode,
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
