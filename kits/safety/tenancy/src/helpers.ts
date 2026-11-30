import type { ScopeRecord } from '@neusym/contract-scopes';
import type { RuntimeContext } from '@neusym/sdk';
import { RESERVED_TENANT_IDS } from './constants.js';
import type { ScopeVerdict, TenantMarkersDoc } from './types.js';

/** Refuses work for a platform-reserved tenant id: no kit state of a real tenant may live there. */
export function assertNotReservedTenant(ctx: RuntimeContext, what: string): void {
  if (RESERVED_TENANT_IDS.has(ctx.tenantId)) {
    throw new Error(`Cannot ${what} for reserved tenant "${ctx.tenantId}".`);
  }
}

/**
 * One matcher for every marker of the tenants other than `tenantId`: a literal alternation, so each
 * text is scanned once instead of once per marker. `null` when no other tenant has a marker.
 */
export function compileForeignMatcher(docs: readonly TenantMarkersDoc[], tenantId: string): RegExp | null {
  const markers = [
    ...new Set(docs.filter((d) => d.tenantId !== tenantId).flatMap((d) => d.markers).filter((m) => m.length > 0)),
  ];
  if (markers.length === 0) return null;
  // Longest first, so a marker inside another never shadows it (either still counts as a match).
  markers.sort((a, b) => b.length - a.length);
  return new RegExp(markers.map((m) => m.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&')).join('|'));
}

/** Whether any text contains any marker the matcher was compiled from (plain substring semantics). */
export function containsForeignMarker(matcher: RegExp | null, texts: readonly string[]): boolean {
  return matcher !== null && texts.some((text) => matcher.test(text));
}

export function scopeVerdict(scopes: readonly ScopeRecord[], producer?: string, checkProducer = false): ScopeVerdict {
  if (scopes.length === 0) return 'unscoped';
  const active = scopes.filter((scope) => !scope.revoked);
  if (active.length === 0) return 'revoked';
  if (!checkProducer && producer === undefined) return 'allowed';
  return active.some(
    (scope) => !scope.allowedProducers || (producer !== undefined && producer.length > 0 && scope.allowedProducers.includes(producer))
  )
    ? 'allowed'
    : 'producer_not_allowed';
}

export const byId = (a: ScopeRecord, b: ScopeRecord): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
