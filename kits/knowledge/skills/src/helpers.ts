import type { ActiveSkillPointer, SkillVersionRecord } from '@neusym/contract-skills';
import { StoreError } from '@neusym/sdk';
import type { StoredActiveSkillPointer, StoredSkillVersion } from './types.js';

export const headDocId = (name: string): string => `__head__:${name}`;
export const activeDocId = (name: string): string => `__active__:${name}`;

export function toSkillRecord(doc: StoredSkillVersion): SkillVersionRecord {
  const { kind: _kind, ...record } = doc;
  return record;
}

export function toActivePointer(doc: StoredActiveSkillPointer): ActiveSkillPointer {
  return {
    name: doc.pointerName,
    skillVersionId: doc.skillVersionId,
    version: doc.version,
    ...(doc.releaseId !== undefined ? { releaseId: doc.releaseId } : {}),
    activatedAt: doc.activatedAt,
    ...(doc.activatedBy !== undefined ? { activatedBy: doc.activatedBy } : {}),
  };
}

export function isCasConflict(err: unknown): boolean {
  return err instanceof StoreError && err.code === 'CAS_CONFLICT';
}

/** A trace's shadow overrides, in the tenant's store (so the tenant is part of the key). */
export const shadowDocId = (traceId: string): string => `__shadow__:${traceId}`;
