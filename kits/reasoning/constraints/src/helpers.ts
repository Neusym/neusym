import type { ActiveConstraintSetPointer, ConstraintSetVersionRecord } from '@neusym/contract-constraints';
import type { StoredActivePointer, StoredConstraintSet } from './types.js';

export const headDocIdFor = (name: string): string => `__head__:${name}`;
export const activeDocIdFor = (name: string): string => `__active__:${name}`;
/** A trace's shadow overrides, in the tenant's store (so the tenant is part of the key). */
export const shadowDocIdFor = (traceId: string): string => `__shadow__:${traceId}`;

export function codedError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

export function toRecord(doc: StoredConstraintSet): ConstraintSetVersionRecord {
  const { kind: _kind, ...record } = doc;
  return record;
}

export function toPointer(doc: StoredActivePointer): ActiveConstraintSetPointer {
  const { kind: _kind, ...ptr } = doc;
  return ptr;
}
