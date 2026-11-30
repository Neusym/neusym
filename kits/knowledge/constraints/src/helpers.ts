import type { ActiveConstraintSetPointer, ConstraintSetVersionRecord } from '@neusym/contract-constraints';
import type { RuntimeContext } from '@neusym/sdk';
import type { StoredActivePointer, StoredConstraintSet } from './types.js';

export const headDocIdFor = (name: string): string => `__head__:${name}`;
export const activeDocIdFor = (name: string): string => `__active__:${name}`;
export const shadowKey = (ctx: RuntimeContext): string => `${ctx.tenantId}\u0000${ctx.traceId}`;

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
