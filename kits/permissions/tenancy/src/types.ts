import type { RuntimeHandles, SystemStoreView } from '@nsym/sdk';
import type { MARKERS_KIND, REGISTRY_HEAD_KIND } from './constants.js';

export interface TenantMarkersDoc {
  tenantId: string;
  kind: typeof MARKERS_KIND;
  markers: string[];
}

export interface RegistryHeadDoc {
  kind: typeof REGISTRY_HEAD_KIND;
  registrations: number;
}

/** How an actor's scopes decide: every scope counts, an active one allows, a revoked one never does. */
export type ScopeVerdict = 'unscoped' | 'allowed' | 'revoked' | 'producer_not_allowed';

export interface TenancyRuntime {
  readonly handles: RuntimeHandles;
  readonly registry: SystemStoreView;
}
