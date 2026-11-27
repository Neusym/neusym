import type { ScopeRecord } from '@nsym/contract-scopes';
import type { RuntimeContext } from '@nsym/sdk';
import { RESERVED_TENANT_IDS } from './constants.js';
import type { ScopeVerdict, TenantMarkersDoc } from './types.js';

/** Refuses work for a platform-reserved tenant id: no kit state of a real tenant may live there. */
export function assertNotReservedTenant(ctx: RuntimeContext, what: string): void {
  if (RESERVED_TENANT_IDS.has(ctx.tenantId)) {
    throw new Error(`Cannot ${what} for reserved tenant "${ctx.tenantId}".`);
  }
}

export function containsForeignMarker(foreignTenants: readonly TenantMarkersDoc[], texts: readonly string[]): boolean {
  return foreignTenants.some((tenant) =>
    tenant.markers.some((marker) => marker.length > 0 && texts.some((text) => text.includes(marker)))
  );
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
