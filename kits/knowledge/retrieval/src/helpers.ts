import type { RetrievalHit } from '@nsym/contract-retrieval';
import { StoreError } from '@nsym/sdk';

export function isCasConflict(err: unknown): boolean {
  return err instanceof StoreError && err.code === 'CAS_CONFLICT';
}

/** A cache write refused because an invalidation ran since its search read its hits. */
export function isFenceStale(err: unknown): boolean {
  return err instanceof StoreError && err.code === 'FENCE_STALE';
}

export const stringList = (value: unknown): string[] | undefined =>
  Array.isArray(value) ? value.filter((s): s is string => typeof s === 'string') : undefined;

/** The scope groups a hit carries: its own, or those of the index document it came from. */
export const scopeGroupsOf = (meta: Record<string, unknown>): string[][] | undefined => {
  const nested = meta.metadata as Record<string, unknown> | undefined;
  const raw = Array.isArray(meta.requiredScopeSets)
    ? meta.requiredScopeSets
    : nested && typeof nested === 'object' && Array.isArray(nested.requiredScopeSets)
      ? nested.requiredScopeSets
      : undefined;
  return raw?.map((group) => stringList(group) ?? []);
};

/**
 * Whether a hit is unverified candidate memory, as its retriever's metadata or the index document's
 * metadata it carries (`metadata.metadata`) says: `candidate: true`, `candidateOnly: true`, or a
 * `claimStatus` other than "verified". The last covers memory documents indexed before the
 * `candidate` flag existed.
 */
export function isCandidateHit(hit: RetrievalHit): boolean {
  const says = (meta: unknown): boolean => {
    if (typeof meta !== 'object' || meta === null) return false;
    const m = meta as { candidate?: unknown; candidateOnly?: unknown; claimStatus?: unknown };
    return (
      m.candidate === true ||
      m.candidateOnly === true ||
      (typeof m.claimStatus === 'string' && m.claimStatus !== 'verified')
    );
  };
  const meta = hit.metadata ?? {};
  return says(meta) || says(meta.metadata);
}
