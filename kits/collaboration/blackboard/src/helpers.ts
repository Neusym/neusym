import type {
  BlackboardChangedAction,
  BlackboardChangedPayload,
  BlackboardContractAction,
  BlackboardContractChangedPayload,
  BlackboardContractRecord,
  BlackboardNoteRecord,
  PathLease,
} from '@neusym/contract-blackboard';
import { toolRefusal, type ToolRefusal } from '@neusym/contract-tools';
import { stableFraction, stableHash } from '@neusym/sdk';
import type { LockDoc, StoredContractDoc, StoredLeaseDoc, StoredNoteDoc } from './types.js';

export function isCasConflict(err: unknown): boolean {
  return (err as { code?: unknown } | null | undefined)?.code === 'CAS_CONFLICT';
}

export async function casRetryDelay(attempt: number, seed: string): Promise<void> {
  const capMs = Math.min(150, 25 * Math.pow(1.5, Math.min(attempt, 6)));
  const bucket = stableFraction([seed, attempt]);
  const delayMs = 2 + Math.floor(bucket * Math.max(1, capMs - 1));
  await new Promise<void>((resolve) => {
    setTimeout(resolve, delayMs);
  });
}

/**
 * An error in the kit's own words. Its message holds only the caller's own arguments, ids, counts and
 * settings, never text another agent or an outside system wrote, so a tool call it refuses can be
 * corrected and made again without tainting the run (`toolRefusal`).
 */
export function codedError(code: string, message: string): ToolRefusal {
  return toolRefusal(code, message);
}

export function lockDocId(resourceScope: string): string {
  return `lock_${stableHash([resourceScope])}`;
}

export function contractDocId(resourceScope: string, contractKey: string): string {
  return `ctr_${stableHash([resourceScope, contractKey])}`;
}

export function noteDocId(resourceScope: string, key: string): string {
  return `note_${stableHash([resourceScope, key])}`;
}

export function toPublicLease(doc: PathLease | StoredLeaseDoc): PathLease {
  return {
    id: doc.id,
    resourceScope: doc.resourceScope,
    holderRunId: doc.holderRunId,
    ...(doc.holderTaskId !== undefined ? { holderTaskId: doc.holderTaskId } : {}),
    paths: [...doc.paths],
    ...(doc.mode !== undefined ? { mode: doc.mode } : {}),
    acquiredAtMs: doc.acquiredAtMs,
    expiresAtMs: doc.expiresAtMs,
    fencingToken: typeof doc.fencingToken === 'number' ? doc.fencingToken : 0,
  };
}

/** The scope's last fencing token (for a lock doc written before tokens, the highest lease token). */
export function fencingCounterOf(lockDoc: LockDoc | undefined): number {
  if (!lockDoc) return 0;
  if (typeof lockDoc.fencingCounter === 'number') return lockDoc.fencingCounter;
  return lockDoc.leases.reduce((max, l) => Math.max(max, typeof l.fencingToken === 'number' ? l.fencingToken : 0), 0);
}

/** A scope's lock doc with `leases`, keeping the fencing counter (never reset by a write). */
export function lockDocData(
  resourceScope: string,
  leases: readonly PathLease[],
  fencingCounter: number
): Record<string, unknown> {
  const doc: LockDoc = { resourceScope, leases, fencingCounter };
  return doc as unknown as Record<string, unknown>;
}

export function toStoredLease(tenantId: string, lease: PathLease): Record<string, unknown> {
  return {
    ...toPublicLease(lease),
    tenantId,
  };
}

export function toPublicContract(doc: BlackboardContractRecord | StoredContractDoc): BlackboardContractRecord {
  return {
    id: doc.id,
    resourceScope: doc.resourceScope,
    contractKey: doc.contractKey,
    boundPaths: [...doc.boundPaths],
    summary: doc.summary,
    schemaOrSignature: doc.schemaOrSignature,
    frozen: doc.frozen,
    status: doc.status,
    version: doc.version,
    sha256: doc.sha256,
    authorKind: doc.authorKind,
    ...(doc.authorActorId !== undefined ? { authorActorId: doc.authorActorId } : {}),
    ...(doc.tainted === true ? { tainted: true } : {}),
    ...(doc.invalidationReason !== undefined ? { invalidationReason: doc.invalidationReason } : {}),
    updatedAtMs: doc.updatedAtMs,
  };
}

export function toPublicNote(doc: BlackboardNoteRecord | StoredNoteDoc): BlackboardNoteRecord {
  return {
    id: doc.id,
    resourceScope: doc.resourceScope,
    key: doc.key,
    kind: doc.kind,
    data: doc.data,
    ...(doc.authorRunId !== undefined ? { authorRunId: doc.authorRunId } : {}),
    ...(doc.authorTaskId !== undefined ? { authorTaskId: doc.authorTaskId } : {}),
    ...(doc.authorActorId !== undefined ? { authorActorId: doc.authorActorId } : {}),
    createdAtMs: doc.createdAtMs,
    updatedAtMs: doc.updatedAtMs,
    ...(doc.expiresAtMs !== undefined ? { expiresAtMs: doc.expiresAtMs } : {}),
  };
}

export function makeChangedPayload(lease: PathLease, action: BlackboardChangedAction): BlackboardChangedPayload {
  return {
    resourceScope: lease.resourceScope,
    holderRunId: lease.holderRunId,
    ...(lease.holderTaskId !== undefined ? { holderTaskId: lease.holderTaskId } : {}),
    leaseId: lease.id,
    action,
  };
}

export function makeContractChangedPayload(
  contract: BlackboardContractRecord,
  action: BlackboardContractAction
): BlackboardContractChangedPayload {
  return {
    resourceScope: contract.resourceScope,
    contractKey: contract.contractKey,
    version: contract.version,
    sha256: contract.sha256,
    action,
  };
}

export function redactRecordDeep(
  value: unknown,
  redactFn: ((text: string) => string) | undefined
): unknown {
  if (!redactFn) return value;
  if (typeof value === 'string') return redactFn(value);
  if (Array.isArray(value)) return value.map((item) => redactRecordDeep(item, redactFn));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactRecordDeep(v, redactFn);
    }
    return out;
  }
  return value;
}

export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}
