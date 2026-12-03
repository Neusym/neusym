import type { ActiveRuleTablePointer, RuleTableVersionRecord } from '@neusym/contract-rules';
import { StoreError } from '@neusym/sdk';
import type { StoredActiveRulePointer, StoredRuleTableVersion } from './types.js';

export const headDocId = (name: string): string => `__head__:${name}`;
export const activeDocId = (name: string): string => `__active__:${name}`;

export function toRuleTableRecord(doc: StoredRuleTableVersion): RuleTableVersionRecord {
  const { kind: _kind, tenantId: _tenantId, ...record } = doc;
  return record;
}

export function toActiveRulePointer(doc: StoredActiveRulePointer): ActiveRuleTablePointer {
  return {
    name: doc.pointerName,
    ruleTableVersionId: doc.ruleTableVersionId,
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
