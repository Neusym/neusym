import { operationParamsHash, OPERATIONS_PORT, type OperationRecord, type OperationsPort } from '@neusym/contract-operations';
import type { ToolDescriptor, ToolInvocationResult } from '@neusym/contract-tools';
import type { RuntimeContext } from '@neusym/sdk';
import { deepFreeze, isPlainObject, matchesToolPattern } from './helpers.js';
import { precheckTargetRead } from './precheck.js';
import type { ToolGatewayRuntime } from './types.js';

const ENVELOPE_KEYS: ReadonlySet<string> = new Set(['data', 'untrusted', 'fetchedAtMs', 'wait']);

/**
 * The outcome a CONFIRMED record answers a repeat of its call with. The journal stores the tool's
 * `{ data, untrusted?, fetchedAtMs? }` envelope; anything else, and a record a person settled
 * (`reconcileOperation`), is untrusted, as procedure-executor reads it.
 */
function recordedOutcome(op: OperationRecord): { data: Record<string, unknown>; untrusted: boolean; fetchedAtMs?: number } {
  const reconciled = op.reconciledAt !== undefined || op.reconciledBy !== undefined || op.reconciledNote !== undefined;
  const raw = op.result;
  if (!isPlainObject(raw)) return { data: {}, untrusted: true };
  if (isPlainObject(raw.data) && Object.keys(raw).every((k) => ENVELOPE_KEYS.has(k))) {
    return {
      data: raw.data,
      untrusted: reconciled || raw.untrusted !== false,
      ...(typeof raw.fetchedAtMs === 'number' && Number.isFinite(raw.fetchedAtMs) ? { fetchedAtMs: raw.fetchedAtMs } : {}),
    };
  }
  return { data: { ...raw }, untrusted: true };
}

/**
 * A write whose operation key is already CONFIRMED is answered from its record, before any
 * `action.authorize` guard spends something for it again: the single-use approval or grant that
 * let it run once, or its budget, would otherwise refuse (or charge) a call that changes nothing.
 * Returning a recorded outcome is a read of that record, so it is authorized as a `read` of the
 * tool (tenant, scope, policy and level guards still decide). The same key with another tool or
 * other arguments is refused (`OPERATION_PARAMS_MISMATCH`). Any other status, or no record,
 * returns undefined: the call goes through the normal path, where the journal decides.
 */
export async function replayConfirmed(
  rt: ToolGatewayRuntime,
  ctx: RuntimeContext,
  tool: ToolDescriptor,
  opKey: string | undefined,
  args: Readonly<Record<string, unknown>>
): Promise<ToolInvocationResult | undefined> {
  if (opKey === undefined || (tool.effect !== 'execute' && tool.effect !== 'commit') || (ctx.mode ?? 'live') !== 'live') {
    return undefined;
  }
  const operations = rt.handles.getPort<OperationsPort>(OPERATIONS_PORT);
  const op = operations ? await operations.getByOpKey(ctx, opKey) : undefined;
  if (!op || op.status !== 'CONFIRMED') return undefined;
  if (op.toolName !== tool.name || op.paramsHash !== operationParamsHash(tool.name, args)) {
    return {
      status: 'denied',
      code: 'OPERATION_PARAMS_MISMATCH',
      reason: `Operation key "${opKey}" was confirmed for another call; it cannot be reused with different tool or parameters.`,
    };
  }
  const denied = await precheckTargetRead(rt, ctx, { toolName: tool.name, effect: 'read', args: deepFreeze(structuredClone(args)) });
  if (denied) {
    return {
      status: 'denied',
      code: denied.code ?? 'ACTION_DENIED',
      ...(denied.reason !== undefined ? { reason: denied.reason } : {}),
      ...(denied.decidedBy !== undefined ? { decidedBy: denied.decidedBy } : {}),
    };
  }
  const outcome = recordedOutcome(op);
  const trustedClaimHonored = !rt.requireAllowlistForTrustedRead || matchesToolPattern(tool.name, rt.trustedReadAllowlist);
  return {
    status: 'ok',
    data: outcome.data,
    ...(outcome.fetchedAtMs !== undefined ? { fetchedAtMs: outcome.fetchedAtMs } : {}),
    untrusted: outcome.untrusted || !trustedClaimHonored,
    idempotentReplay: true,
  };
}
