import type { SearchIndexScopeFilter } from '@neusym/contract-search-index';
import { MEMORY_CLAIM_NOT_FOUND, memoryIndexDocId, type MemoryClaimRecord } from '@neusym/contract-memory';
import { stableJson, type RuntimeContext } from '@neusym/sdk';

export const indexDocId = memoryIndexDocId;

export function renderClaimText(claim: Pick<MemoryClaimRecord, 'title' | 'content' | 'kind'>): string {
  const parts: string[] = [];
  if (claim.title) parts.push(claim.title);
  if (typeof claim.content === 'string') {
    parts.push(claim.content);
  } else if (claim.content !== null && typeof claim.content === 'object') {
    parts.push(stableJson(claim.content));
  } else {
    parts.push(String(claim.content));
  }
  return parts.join('\n');
}

/**
 * Whether `ctx` may read `claim`. Fails closed: an actor-scoped claim is visible only to its owner,
 * so a context with no actor (a timer, a system task) never sees anyone's private claims.
 */
export function isClaimVisible(
  claim: MemoryClaimRecord,
  ctx: RuntimeContext,
  scopeFilter: SearchIndexScopeFilter | undefined
): boolean {
  if (scopeFilter?.revoked === true) return false;
  if (claim.scope === 'actor' && (!claim.actorId || claim.actorId !== ctx.actorId)) {
    return false;
  }
  const active = scopeFilter?.activeScopeIds ?? [];
  if (claim.allowedScopes && claim.allowedScopes.length > 0) {
    if (!claim.allowedScopes.some((s) => active.includes(s))) return false;
  }
  for (const group of claim.requiredScopeSets ?? []) {
    if (group.length > 0 && !group.some((s) => active.includes(s))) return false;
  }
  return true;
}

/**
 * Whether `decaySweep` drops `claim` at `nowMs`: a candidate past its `expiresAtMs`, or one whose
 * confidence has decayed to `minDecayConfidence` (with a half-life set). Reads leave such a claim
 * out before a sweep has run, so expiry never waits on one.
 */
export function isSweptOut(
  claim: MemoryClaimRecord,
  nowMs: number,
  decayHalfLifeDays: number,
  minDecayConfidence: number
): boolean {
  if (claim.status !== 'candidate') return false;
  if (claim.expiresAtMs !== undefined && nowMs >= claim.expiresAtMs) return true;
  if (decayHalfLifeDays <= 0) return false;
  const updatedMs = Date.parse(claim.updatedAt);
  const refMs = claim.lastRecalledAtMs ?? (Number.isFinite(updatedMs) ? updatedMs : nowMs);
  const ageMs = Math.max(0, nowMs - refMs);
  const decayed = (claim.confidence ?? 0.5) * Math.pow(0.5, ageMs / (decayHalfLifeDays * 86_400_000));
  return decayed <= minDecayConfidence && ageMs > 0;
}

/** Thrown by `verifyClaim` and `invalidateClaim` for an unknown id, with a stable code callers can match. */
export function claimNotFound(claimId: string): Error {
  return Object.assign(new Error(`Memory claim "${claimId}" was not found.`), {
    code: MEMORY_CLAIM_NOT_FOUND,
  });
}

/** Copies scope groups, dropping empty ones (an empty group restricts nothing). */
export function normalizeScopeSets(
  sets: readonly (readonly string[])[] | undefined
): string[][] | undefined {
  const groups = (sets ?? []).filter((g) => g.length > 0).map((g) => [...g]);
  return groups.length > 0 ? groups : undefined;
}

/**
 * Why an admission may not replace the claim already stored under its id, if it may not. Only
 * the claim's owner may replace it, only while it is visible to them, and never once it is
 * invalidated (no revival) or verified (verified content changes only through a new claim).
 */
export function replacementRefusal(
  existing: MemoryClaimRecord,
  ctx: RuntimeContext,
  scopeFilter: SearchIndexScopeFilter | undefined
): { readonly code: string; readonly reason: string } | undefined {
  if (existing.actorId !== ctx.actorId || !isClaimVisible(existing, ctx, scopeFilter)) {
    return {
      code: 'CLAIM_ID_CONFLICT',
      reason: `Memory claim id "${existing.id}" is already in use.`,
    };
  }
  if (existing.status === 'invalidated') {
    return {
      code: 'CLAIM_INVALIDATED',
      reason: `Memory claim "${existing.id}" was invalidated and cannot be revived; admit a new claim instead.`,
    };
  }
  if (existing.status === 'verified') {
    return {
      code: 'CLAIM_VERIFIED',
      reason: `Memory claim "${existing.id}" is verified and cannot be replaced; invalidate it and admit a new claim.`,
    };
  }
  return undefined;
}
