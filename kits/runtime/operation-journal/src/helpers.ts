import {
  CODE_OPERATION_IN_FLIGHT,
  CODE_OPERATION_OUTCOME_UNKNOWN,
  CODE_OPERATION_PARAMS_MISMATCH,
  CODE_OPERATION_REJECTED,
  type OperationRecord,
} from '@neusym/contract-operations';
import type { ActionAuthorizeInput, ActionExecuteOutput } from '@neusym/contract-tools';
import { sha256Hex, stableHash, StoreError, type StoredDoc } from '@neusym/sdk';
import { ACTION_OUTPUT_ENVELOPE_KEYS, OPERATIONS_COLLECTION } from './constants.js';

/**
 * The document id an operation is journaled under: 128 bits of SHA-256 of its key, so distinct keys
 * never share a record (review: the 53-bit hash this replaces could collide at scale).
 */
export function opDocId(opKey: string): string {
  return `op_${sha256Hex(opKey).slice(0, 32)}`;
}

/** The id records written before `opDocId` used SHA-256 were stored under; read, never written. */
export function legacyOpDocId(opKey: string): string {
  return `op_${stableHash(opKey)}`;
}

/** An operation's record: under its id, else under the id it had before (an older journal's record). */
export async function findOperationDoc(
  store: { get<T>(collection: string, id: string): Promise<StoredDoc<T> | undefined> },
  opKey: string
): Promise<StoredDoc<OperationRecord> | undefined> {
  const current = await store.get<OperationRecord>(OPERATIONS_COLLECTION, opDocId(opKey));
  if (current) return current;
  const legacy = await store.get<OperationRecord>(OPERATIONS_COLLECTION, legacyOpDocId(opKey));
  return legacy?.data.opKey === opKey ? legacy : undefined;
}

export function isCasConflict(err: unknown): boolean {
  return err instanceof StoreError && err.code === 'CAS_CONFLICT';
}

export function isDefinitiveRejection(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; outcome?: unknown };
  return e.code === CODE_OPERATION_REJECTED || e.outcome === 'rejected';
}

export function isWriteEffect(effect: ActionAuthorizeInput['effect']): boolean {
  return effect === 'execute' || effect === 'commit';
}

/** A record `reconcileOperation` (or un-declassified `sweepUnknown`) settled. */
export function wasReconciled(op: OperationRecord): boolean {
  if (op.reconciledSource === 'probe' && op.result?.untrusted === false) return false;
  return (
    op.reconciledAt !== undefined ||
    op.reconciledBy !== undefined ||
    op.reconciledNote !== undefined ||
    op.reconciledSource !== undefined
  );
}

/**
 * The stored form of a result a person settled through `reconcileOperation`: an action-output
 * envelope with `untrusted: true`. A person's account of an outcome is not a tool output the
 * gateway judged, so the `untrusted` it carries is overridden; honouring `untrusted: false` would
 * let a reconcile mint trusted evidence that completion checks on trusted artifacts accept. An
 * envelope keeps its `data` (and `fetchedAtMs`); any other object becomes the `data` whole, so a
 * retry replays a well-formed tool result. A `wait` is dropped: a settled operation awaits nothing.
 */
export function untrustedReconciledResult(
  result: Readonly<Record<string, unknown>> | undefined,
  opKey: string
): Readonly<Record<string, unknown>> {
  if (result === undefined) return { data: { reconciled: true, opKey }, untrusted: true };
  const data = result.data;
  const isEnvelope =
    Object.hasOwn(result, 'data') &&
    data !== null &&
    typeof data === 'object' &&
    !Array.isArray(data) &&
    Object.keys(result).every((k) => ACTION_OUTPUT_ENVELOPE_KEYS.has(k));
  if (!isEnvelope) return { data: { ...result }, untrusted: true };
  const fetchedAtMs =
    typeof result.fetchedAtMs === 'number' && Number.isFinite(result.fetchedAtMs) ? result.fetchedAtMs : undefined;
  return { data, untrusted: true, ...(fetchedAtMs !== undefined ? { fetchedAtMs } : {}) };
}

export const resolveExistingOperation = (
  existing: OperationRecord,
  toolName: string,
  paramsHash: string
): ActionExecuteOutput => {
  if (existing.toolName !== toolName || existing.paramsHash !== paramsHash) {
    throw Object.assign(
      new Error(
        `Operation key "${existing.opKey}" already exists with different parameters (expected "${existing.toolName}").`
      ),
      { code: CODE_OPERATION_PARAMS_MISMATCH }
    );
  }
  if (existing.status === 'CONFIRMED') {
    // A settled record replays untrusted, including one stored before reconcile marked it so.
    if (wasReconciled(existing)) {
      return untrustedReconciledResult(existing.result, existing.opKey) as unknown as ActionExecuteOutput;
    }
    return (existing.result ??
      untrustedReconciledResult(undefined, existing.opKey)) as unknown as ActionExecuteOutput;
  }
  if (existing.status === 'REJECTED') {
    throw Object.assign(
      new Error(existing.errorMessage ?? `Operation "${existing.opKey}" was previously rejected.`),
      { code: existing.errorCode ?? CODE_OPERATION_REJECTED }
    );
  }
  throw Object.assign(
    new Error(
      `Operation "${existing.opKey}" is in status "${existing.status}" and must be reconciled before retrying.`
    ),
    { code: existing.status === 'UNKNOWN' ? CODE_OPERATION_OUTCOME_UNKNOWN : CODE_OPERATION_IN_FLIGHT }
  );
};
