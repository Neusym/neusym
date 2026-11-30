import type { KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const TENANCY_KIT: KitManifest = kitJson as KitManifest;

/**
 * Reserved tenant id under which this kit keeps its cross-tenant registry (the DLP markers of
 * every tenant). No real tenant may use it; `tenant-admit` and `tenant-scope` reject it.
 */
export const PLATFORM_TENANT_ID = '__platform__';

export const MARKERS_COLLECTION = 'dlp_markers';
export const MARKERS_KIND = 'tenant_markers';
/**
 * One document every registration rewrites (compare-and-set), so registrations commit one at a time:
 * a registration whose clash check read the registry before another one committed is retried.
 */
export const REGISTRY_HEAD_ID = '__registry__';
export const REGISTRY_HEAD_KIND = 'registry_head';
export const MAX_MARKER_WRITE_ATTEMPTS = 5;
/** Reserved internal tenant identifiers that no user tenant may use. */
export const RESERVED_TENANT_IDS: ReadonlySet<string> = new Set([PLATFORM_TENANT_ID, REGISTRY_HEAD_ID, '__queue__']);
/** The most per-tenant foreign-marker matchers kept between registry changes (then rebuilt on demand). */
export const MAX_CACHED_MATCHERS = 1024;
