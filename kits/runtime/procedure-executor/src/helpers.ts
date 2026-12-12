import { INPUT_TAINT_CONTEXT_KINDS } from '@neusym/contract-executor';
import { operationParamsHash, type OperationRecord } from '@neusym/contract-operations';
import type { RunCheckpoint } from '@neusym/contract-tasks';
import { stableFraction, type ContextItem } from '@neusym/sdk';
import { ACTION_OUTPUT_ENVELOPE_KEYS, STATE_FORMAT } from './constants.js';
import type { ParsedProcedureState } from './types.js';

/**
 * Pause before retry `n` of a call that lost a guard commit race: growing, with jitter from the task
 * id (not a random source: kits stay deterministic) so sibling runs do not collide again in step.
 */
export function guardConflictPauseMs(taskId: string, n: number): number {
  const jitter = stableFraction([taskId, n]);
  return Math.round(10 * 2 ** n * (0.5 + jitter));
}

export function parseState(checkpoint: RunCheckpoint): ParsedProcedureState {
  const raw = checkpoint.executorState;
  if (raw === undefined) {
    return checkpoint.step === 0 ? { kind: 'fresh' } : { kind: 'unrecognized' };
  }
  if (raw.format === STATE_FORMAT && raw.phase === 'requeued') {
    // `runnerUnavailableRequeues`: the name the first version of this state used.
    const n = raw.requeues ?? raw.runnerUnavailableRequeues;
    return checkpoint.step === 0 && typeof n === 'number' && Number.isInteger(n) && n >= 1
      ? { kind: 'fresh', requeues: n }
      : { kind: 'unrecognized' };
  }
  if (
    raw.format !== STATE_FORMAT ||
    (raw.phase !== 'invoked' && raw.phase !== 'parked') ||
    typeof raw.toolName !== 'string' ||
    raw.toolName.length === 0 ||
    typeof raw.callId !== 'string' ||
    raw.callId.length === 0 ||
    typeof raw.opKey !== 'string' ||
    raw.opKey.length === 0
  ) {
    return { kind: 'unrecognized' };
  }
  return {
    kind: 'resumed',
    state: {
      format: STATE_FORMAT,
      phase: raw.phase,
      toolName: raw.toolName,
      callId: raw.callId,
      opKey: raw.opKey,
    },
  };
}

/**
 * Whether one context item marks the task's inputs tainted. A procedure run feeds no context to a
 * model: its only input is the task's `procedureInput`, written by whoever created the task. So the
 * run is tainted by the markers that say who wrote that from tainted context (a plan step fed by a
 * tainted step, a tainted parent's delegation), not by context items no model reads here (a retry's
 * failure details, an external document). A marker counts whatever its own `tainted` flag says.
 */
export function marksInputTainted(item: ContextItem): boolean {
  return INPUT_TAINT_CONTEXT_KINDS.includes(item.kind);
}

/**
 * Extracts `{ data, untrusted, fetchedAtMs }` from a journaled `OperationRecord.result`.
 * Operations confirmed automatically by `operation-journal` store the `ActionExecuteOutput` envelope
 * `{ data, untrusted?, fetchedAtMs? }`, and its `untrusted` is the tool's own, as the gateway would
 * have judged it. A record a person settled through `reconcileOperation` is untrusted whatever its
 * result claims: the journal stores it so, and this check holds for a record settled before that
 * rule (or by another operations@1 provider), so a reconcile can never mint a trusted artifact.
 */
export function extractConfirmedOutcome(op: OperationRecord): {
  readonly data: Record<string, unknown>;
  readonly untrusted: boolean;
  readonly fetchedAtMs?: number;
} {
  const reconciled =
    op.reconciledAt !== undefined || op.reconciledBy !== undefined || op.reconciledNote !== undefined;
  const raw = op.result;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { data: {}, untrusted: true };
  }
  const keys = Object.keys(raw);
  const looksLikeEnvelope =
    Object.hasOwn(raw, 'data') &&
    raw.data !== null &&
    typeof raw.data === 'object' &&
    !Array.isArray(raw.data) &&
    keys.every((k) => ACTION_OUTPUT_ENVELOPE_KEYS.has(k));
  if (looksLikeEnvelope) {
    const fetchedAtMs =
      typeof raw.fetchedAtMs === 'number' && Number.isFinite(raw.fetchedAtMs) ? raw.fetchedAtMs : undefined;
    return {
      data: raw.data as Record<string, unknown>,
      untrusted: reconciled || raw.untrusted !== false,
      ...(fetchedAtMs !== undefined ? { fetchedAtMs } : {}),
    };
  }
  return { data: { ...raw }, untrusted: true };
}


/**
 * The journal's parameter hash of a call (`operationParamsHash`), or `undefined` when its arguments
 * are not plain JSON, which no journal record can have been made from.
 */
export function paramsHashOf(toolName: string, args: Readonly<Record<string, unknown>>): string | undefined {
  try {
    return operationParamsHash(toolName, args);
  } catch {
    return undefined;
  }
}
