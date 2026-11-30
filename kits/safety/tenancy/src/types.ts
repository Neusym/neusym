import type { RuntimeHandles, SystemStoreView } from '@neusym/sdk';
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

/**
 * The marker registry as last read, tagged with the store version of its head document (every
 * marker write rewrites the head in the same commit), plus each tenant's compiled foreign-marker
 * matcher (`null`: no foreign markers).
 */
export interface MarkerCache {
  readonly headVersion: number;
  readonly docs: readonly TenantMarkersDoc[];
  readonly foreignMatchers: Map<string, RegExp | null>;
}

export interface TenancyRuntime {
  readonly handles: RuntimeHandles;
  readonly registry: SystemStoreView;
  /** Replaced whenever the registry head moves; read and written only as `rt.markerCache`. */
  markerCache: MarkerCache | undefined;
}
