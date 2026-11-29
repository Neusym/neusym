import type { KitManifest } from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const RETRIEVAL_KIT: KitManifest = kitJson as KitManifest;

export const CACHE_COLLECTION = 'retrieval_cache' as const;

export const STATS_DOC_ID = '__stats__' as const;

export const DEFAULT_LIMIT = 20;

/**
 * Store fence every cache invalidation advances before it deletes anything. A search reads its epoch
 * before it reads any hits and writes its cache entry only while the epoch is unchanged, so hits read
 * before an invalidation are never cached after it.
 */
export const CACHE_WRITE_FENCE = 'cache-write' as const;
