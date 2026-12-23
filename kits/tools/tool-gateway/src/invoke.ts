import { APPROVAL_SIGNAL_KIND, APPROVALS_PORT, type ApprovalAsker, type ApprovalsPort } from '@neusym/contract-approvals';
import { SECRETS_PORT, type SecretsPort } from '@neusym/contract-secrets';
import {
  CODE_ACTION_ARGS_CHANGED,
  CODE_ACTION_DENIED,
  CODE_APPROVAL_REQUIRED,
  CODE_APPROVAL_USED,
  CODE_CONTRACT_BREAKING_PAYLOAD,
  CODE_DECLASSIFICATION_SCHEMA_FAILED,
  CODE_FUTURE_FETCH_TIMESTAMP,
  CODE_INVALID_TOOL_ARGS,
  CODE_MISSING_FETCH_TIMESTAMP,
  CODE_OP_KEY_FIELD_MISSING,
  CODE_OPERATION_PROBE_DENIED,
  CODE_SHADOW_SIDE_EFFECT_BLOCKED,
  CODE_STALE_CONNECTOR_PAYLOAD,
  CODE_TARGET_STATE_UNREADABLE,
  CODE_TOOL_EXECUTION_ERROR,
  CODE_UNKNOWN_TOOL,
  findDisallowedDeclassifiedContent,
  findUnsafeDeclassificationSchema,
  isToolRefusal,
  POINT_ACTION_AUTHORIZE,
  POINT_ACTION_EXECUTE,
  type ActionExecuteOutput,
  type ToolDescriptor,
  type ToolInvocationRequest,
  type ToolInvocationResult,
  type ToolProbeInput,
  type ToolProbeResult,
} from '@neusym/contract-tools';
import {
  sha256Hex,
  stableJson,
  validateJsonValue,
  type ActionProposal,
  type JsonSchema,
  type RuntimeContext,
} from '@neusym/sdk';
import { deepFreeze, isPlainObject, matchesToolPattern, notStarted, redactedError, resolveOpKey } from './helpers.js';
import { precheckTargetRead } from './precheck.js';
import { replayConfirmed } from './replay.js';
import type { RegisteredTool, ToolGatewayRuntime } from './types.js';

/**
 * A commit that needs approval gets a request a person can decide, and the result names it as
 * what to wait for. Only for commit tools (what approvals@1 decides), only for live work (a replay
 * or a simulation never asks a person), and only when an approvals@1 provider is bound. A call
 * refused again for the same reason gets the same request back (`ensureApproval`).
 */
/** Whether `readTarget` reads anything: a commit or execute tool that can read its target, in live work. */
export const readsTargetState = (registered: RegisteredTool, ctx: RuntimeContext): boolean =>
  registered.readTargetState !== undefined &&
  (registered.descriptor.effect === 'commit' || registered.descriptor.effect === 'execute') &&
  (ctx.mode ?? 'live') === 'live';

/**
 * Reads the current state of what a commit tool's call would change, and its digest. Only for
 * commit tools that can read it, and only in live work: a replay or a simulation never reaches the
 * system the tool acts on. The credential the tool declares is leased for the read and released
 * after it, like any call's. Callers run `precheckTargetRead` first.
 */
export const readTarget = async (
  rt: ToolGatewayRuntime,
  ctx: RuntimeContext,
  registered: RegisteredTool,
  args: Record<string, unknown>,
  callId?: string
): Promise<{ state: unknown; hash: string } | undefined> => {
  const { handles } = rt;
  if (!registered.readTargetState || !readsTargetState(registered, ctx)) {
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

export const probeRegisteredTool = async (
  rt: ToolGatewayRuntime,
  ctx: RuntimeContext,
  registered: RegisteredTool | undefined,
  input: ToolProbeInput
): Promise<ToolProbeResult | undefined> => {
  const { handles, declassificationAllowlist, maxDeclassifiedStringLength, maxDeclassifiedBytes } = rt;
  if (!registered?.probeOperation || (ctx.mode ?? 'live') !== 'live') {
    return undefined;
  }
  // The probe leases the tool's credential and reaches the live system, so the read-only precheck
  // runs first, as a `read`: the probe changes nothing (a kill switch lets it settle outcomes), and
  // without the operation key, whose UNKNOWN outcome is what the probe settles. A revoked scope, a
  // tenant or actor mismatch or a policy denial stops it before anything is leased.
  const denied = await precheckTargetRead(rt, ctx, {
    toolName: registered.descriptor.name,
    effect: 'read',
    args: deepFreeze(structuredClone(input.args)),
  });
  if (denied) {
    throw Object.assign(
      new Error(
        `Probing operation "${input.opKey}" of "${registered.descriptor.name}" was denied: ${denied.reason ?? 'action.authorize denied it.'}`
      ),
      {
        code: CODE_OPERATION_PROBE_DENIED,
        guardCode: denied.code ?? CODE_ACTION_DENIED,
        ...(denied.decidedBy !== undefined ? { decidedBy: denied.decidedBy } : {}),
      }
    );
  }
  const secrets = handles.getPort<SecretsPort>(SECRETS_PORT);
  const credentialTarget = registered.descriptor.credentialTarget;
  if (credentialTarget && !secrets) {
    throw new Error(`Tool "${registered.descriptor.name}" requires ${SECRETS_PORT} for "${credentialTarget}".`);
  }
  const lease = credentialTarget ? await secrets!.leaseForTarget(ctx, credentialTarget) : undefined;
  try {
    let raw: ToolProbeResult;
    try {
      raw = await registered.probeOperation(
        {
          opKey: input.opKey,
          args: structuredClone(input.args),
          paramsHash: input.paramsHash,
        },
        {
          ctx,
          opKey: input.opKey,
          ...(lease !== undefined ? { secretValue: lease.secretValue } : {}),
        }
      );
    } catch (err) {
      // The text comes from the external system and may echo the credential leased for the probe.
      throw redactedError(err, secrets ? (text) => secrets.redactText(ctx, text) : undefined);
    }
    if (!raw || (raw.status !== 'CONFIRMED' && raw.status !== 'REJECTED' && raw.status !== 'PENDING')) {
      throw new Error(`Tool "${registered.descriptor.name}" probeOperation returned an invalid status.`);
    }
    const safeData =
      raw.data !== undefined && isPlainObject(raw.data)
        ? (secrets ? secrets.redactValue(ctx, raw.data) : raw.data)
        : undefined;
    const safeReason =
      typeof raw.reason === 'string'
        ? (secrets ? secrets.redactText(ctx, raw.reason) : raw.reason)
        : undefined;
    let declassified = false;
    const policy = registered.descriptor.probeDeclassifies ?? registered.descriptor.declassifies;
    if (
      raw.status === 'CONFIRMED' &&
      safeData !== undefined &&
      policy !== undefined &&
      declassificationAllowlist.has(registered.descriptor.name)
    ) {
      const schemaIssues = findUnsafeDeclassificationSchema(policy.outputSchema, {
        maxStringLength: maxDeclassifiedStringLength,
      });
      const contentIssues =
        schemaIssues.length > 0
          ? schemaIssues
          : [
              ...validateJsonValue(policy.outputSchema, safeData),
              ...findDisallowedDeclassifiedContent(safeData, maxDeclassifiedBytes),
            ];
      declassified = contentIssues.length === 0;
    }
    return {
      status: raw.status,
      ...(safeData !== undefined ? { data: safeData } : {}),
      ...(typeof raw.fetchedAtMs === 'number' && Number.isFinite(raw.fetchedAtMs) ? { fetchedAtMs: raw.fetchedAtMs } : {}),
      ...(typeof raw.errorCode === 'string' && raw.errorCode.length > 0 ? { errorCode: raw.errorCode } : {}),
      ...(safeReason !== undefined ? { reason: safeReason } : {}),
      ...(declassified ? { declassified: true } : {}),
    };
  } finally {
    if (lease !== undefined && secrets?.releaseLease !== undefined) {
      await secrets.releaseLease(ctx, lease.leaseId).catch(() => undefined);
    }
  }
};

export const withApprovalWait = async (
  rt: ToolGatewayRuntime,
  ctx: RuntimeContext,
  tool: ToolDescriptor,
  request: ToolInvocationRequest,
  refused: ToolInvocationResult,
  askedBy: readonly ApprovalAsker[],
  targetStateHash?: string
): Promise<ToolInvocationResult> => {
  const { handles } = rt;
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
      ...(askedBy.length > 0 ? { askedBy } : {}),
    });
    // A request the workspace's decision rule approved as it opened is waited on too: its signal is
    // already resolved, so the run resumes at once and the call goes through with its grant.
    const approvedByRule = approval.status === 'approved' && approval.decidedByRule !== undefined && (approval.usedCount ?? 0) === 0;
    if (approval.status !== 'pending' && !approvedByRule) return refused;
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
export const invokeTool = async (
  rt: ToolGatewayRuntime,
  ctx: RuntimeContext,
  registered: RegisteredTool | undefined,
  request: ToolInvocationRequest
): Promise<ToolInvocationResult> => {
    const { handles, enforceFreshness, maxClockSkewMs, declassificationAllowlist, maxDeclassifiedStringLength, maxDeclassifiedBytes } = rt;
    const tool = registered?.descriptor;
    if (!registered || !tool) {
      return {
        status: 'invalid_args',
        code: CODE_UNKNOWN_TOOL,
        reason: `Unknown tool "${request.toolName}".`,
      };
    }

    // 1. Validate malformed tool arguments BEFORE authorization or execution (v5-25)
    const argErrors = validateJsonValue(tool.inputSchema as unknown as JsonSchema, request.args);
    if (argErrors.length > 0) {
      return {
        status: 'invalid_args',
        code: CODE_INVALID_TOOL_ARGS,
        reason: argErrors.join(' '),
      };
    }

    // 2. Run 2-phase action.authorize guards (level ceiling, taint guard, tenant scope, budget, etc.)
    // review #3: guards see one deeply frozen copy of the arguments, so no guard can change what
    // the others (or the tool) see, and what executes is compared against exactly this copy.
    const authorizedArgs = deepFreeze(structuredClone(request.args));
    const authorizedArgsJson = stableJson(authorizedArgs);
    // The operation key is fixed before any guard runs, so guards, the journal and the tool all
    // see the one key this call is recorded and replayed under.
    const keyed = resolveOpKey(ctx, tool, request, authorizedArgs);
    if ('missing' in keyed) {
      return {
        status: 'invalid_args',
        code: CODE_OP_KEY_FIELD_MISSING,
        reason: `Tool "${tool.name}" keys its operations on ${tool.opKeyFields!.join(', ')}; this call has no ${keyed.missing.join(', ')}.`,
      };
    }
    const opKey = keyed.opKey;
    const keyedRequest: ToolInvocationRequest = opKey !== undefined ? { ...request, opKey } : request;
    // An operation already done is answered from its record, before anything is spent on it again.
    const replayed = await replayConfirmed(rt, ctx, tool, opKey, authorizedArgs, request.tainted);
    if (replayed) return replayed;
    const baseProposal: ActionProposal = {
      toolName: tool.name,
      effect: tool.effect,
      args: authorizedArgs,
      opKey,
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
    if (readsTargetState(registered, ctx)) {
      const precheck = await precheckTargetRead(rt, ctx, baseProposal);
      if (precheck) {
        return {
          status: 'denied',
          code: precheck.code ?? CODE_ACTION_DENIED,
          reason: precheck.reason,
          ...(precheck.decidedBy !== undefined ? { decidedBy: precheck.decidedBy } : {}),
        };
      }
      try {
        targetStateHash = (await readTarget(rt, ctx, registered, authorizedArgs as Record<string, unknown>, request.callId))?.hash;
      } catch (err) {
        const secrets = handles.getPort<SecretsPort>(SECRETS_PORT);
        const raw = err instanceof Error ? err.message : String(err);
        return {
          status: 'error',
          code: CODE_TARGET_STATE_UNREADABLE,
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
        code: auth.code ?? CODE_ACTION_DENIED,
        reason: auth.reason,
        ...(auth.decidedBy !== undefined ? { decidedBy: auth.decidedBy } : {}),
      };
    }
    if (auth.decision === 'require_approval') {
      // Every check that asked, not only the first one the result names: whichever order they run in,
      // the request says that something besides the authority's grant sent the call to a person.
      const askedBy = auth.stageOutcomes
        .filter((o) => o.vote.decision === 'require_approval' && o.kitId !== auth.authorityKit)
        .map((o) => ({ by: `${o.kitId}:${o.stage}`, code: o.vote.code ?? CODE_APPROVAL_REQUIRED }));
      return withApprovalWait(
        rt,
        ctx,
        tool,
        keyedRequest,
        {
          status: 'require_approval',
          code: auth.code ?? CODE_APPROVAL_REQUIRED,
          reason: auth.reason,
          ...(auth.decidedBy !== undefined ? { decidedBy: auth.decidedBy } : {}),
        },
        askedBy,
        targetStateHash
      );
    }

    // The run may have waited for this approval: without it, all the agent sees is that the call ran.
    const approvedBy = auth.stageOutcomes.find((o) => o.vote.code === CODE_APPROVAL_USED)?.vote.reason;

    // Whether the tool's own `untrusted: false` counts, on a result or on a refusal it throws. Under
    // `requireAllowlistForTrustedRead` only an allowlisted tool may say so: third-party connector
    // code that claims it cannot keep the run clean on its own word.
    const trustedClaimHonored =
      !rt.requireAllowlistForTrustedRead || matchesToolPattern(tool.name, rt.trustedReadAllowlist);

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
                { code: CODE_ACTION_ARGS_CHANGED }
              )
            );
          }
          // Outside live work only a `read` reaches the live tool. A write in shadow or simulation
          // mode is answered by a gate stage (an eval replay's recording, a simulation dry run, the
          // release shadow gate); one that gets here met none of them, so it is refused before any
          // credential is leased, whichever kits the workspace loads.
          const nonLiveMode = [execCtx.mode, ctx.mode].find((m) => m !== undefined && m !== 'live');
          if (nonLiveMode !== undefined && tool.effect !== 'read') {
            throw notStarted(
              Object.assign(
                new Error(
                  `Tool "${tool.name}" (${tool.effect}) is blocked in ${nonLiveMode} mode: no stage answered the call, and a side effect never runs live outside live work.`
                ),
                { code: CODE_SHADOW_SIDE_EFFECT_BLOCKED }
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
              ...(opKey !== undefined ? { opKey } : {}),
              ...(targetStateHash !== undefined ? { targetStateHash } : {}),
              ...(request.tainted !== undefined ? { tainted: request.tainted } : {}),
              ...(request.modelFree === true ? { modelFree: true } : {}),
              ...(request.noWait === true ? { noWait: true } : {}),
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
          code: CODE_CONTRACT_BREAKING_PAYLOAD,
          reason: 'Connector payload must be an object with an object "data" field.',
        };
      }
      if (tool.dataContract) {
        if (enforceFreshness && tool.dataContract.maxAgeMs !== undefined) {
          // A freshness contract cannot be checked without a timestamp: missing means not fresh.
          if (typeof rawResult.fetchedAtMs !== 'number' || !Number.isFinite(rawResult.fetchedAtMs)) {
            return {
              status: 'quarantined',
              code: CODE_MISSING_FETCH_TIMESTAMP,
              reason: `Connector payload carries no "fetchedAtMs" but the tool declares maxAgeMs ${tool.dataContract.maxAgeMs}ms.`,
            };
          }
          const rawAgeMs = ctx.nowMs() - rawResult.fetchedAtMs;
          // A timestamp slightly ahead is clock skew (an upstream server's clock, a stepped wall
          // clock) and counts as age 0; one further ahead than the tolerance cannot be trusted.
          if (rawAgeMs < -maxClockSkewMs) {
            return {
              status: 'quarantined',
              code: CODE_FUTURE_FETCH_TIMESTAMP,
              reason: `Connector payload fetchedAtMs (${rawResult.fetchedAtMs}) is ${-rawAgeMs}ms in the future (now ${ctx.nowMs()}), beyond the ${maxClockSkewMs}ms clock-skew tolerance.`,
            };
          }
          const ageMs = Math.max(0, rawAgeMs);
          if (ageMs > tool.dataContract.maxAgeMs) {
            return {
              status: 'quarantined',
              code: CODE_STALE_CONNECTOR_PAYLOAD,
              reason: `Connector payload age ${ageMs}ms exceeds maxAgeMs ${tool.dataContract.maxAgeMs}ms.`,
            };
          }
        }
        for (const reqField of tool.dataContract.requiredFields ?? []) {
          if (!Object.hasOwn(rawResult.data, reqField) || rawResult.data[reqField] === undefined) {
            return {
              status: 'quarantined',
              code: CODE_CONTRACT_BREAKING_PAYLOAD,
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
            code: CODE_CONTRACT_BREAKING_PAYLOAD,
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

      // Fails safe: connector content is untrusted unless the connector says otherwise.
      return {
        status: 'ok',
        ...(approvedBy !== undefined ? { reason: approvedBy } : {}),
        data: safeData,
        ...(fetchedAtMs !== undefined ? { fetchedAtMs } : {}),
        ...(wait !== undefined ? { wait } : {}),
        untrusted: rawResult.untrusted !== false || !trustedClaimHonored,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const safeMsg = secrets ? secrets.redactText(ctx, msg) : msg;
      const errCode =
        err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string' && (err as { code: string }).code.length > 0
          ? (err as { code: string }).code
          : CODE_TOOL_EXECUTION_ERROR;
      return {
        status: 'error',
        code: errCode,
        reason: safeMsg,
        // An error may quote what the connector talked to, so it counts as connector-controlled
        // content, unless the tool raised it to refuse the call in its own words (`toolRefusal`).
        untrusted: !(isToolRefusal(err) && trustedClaimHonored),
      };
    }
};
