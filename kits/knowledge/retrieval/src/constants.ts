import type { KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const RETRIEVAL_KIT: KitManifest = kitJson as KitManifest;

export const CACHE_COLLECTION = 'retrieval_cache' as const;

/** Stats documents are `__stats__:<kit instance>`; one named `__stats__` alone predates that. */
export const STATS_DOC_ID = '__stats__' as const;

/** How often a kit instance writes the cache counters it gathered for a tenant, at most. */
export const STATS_FLUSH_INTERVAL_MS = 1000;

/**
 * Store fence counting the tenant's cache generations. Retiring every cached result (a new source
 * or claim can match any query) advances it; entries of an older generation are never served.
 */
export const CACHE_GENERATION_FENCE = 'cache-generation' as const;

export const DEFAULT_LIMIT = 20;

/**
 * Store fence every cache invalidation advances before it deletes anything. A search reads its epoch
 * before it reads any hits and writes its cache entry only while the epoch is unchanged, so hits read
 * before an invalidation are never cached after it.
 */
export const CACHE_WRITE_FENCE = 'cache-write' as const;
