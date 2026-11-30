import type { RetrievalHit } from '@neusym/contract-retrieval';
import type { RuntimeHandles } from '@neusym/sdk';

export interface CacheEntryDoc {
  readonly recordKind: 'cache_entry';
  readonly tenantId: string;
  readonly cacheKey: string;
  readonly query: string;
  readonly actorId?: string;
  readonly hits: readonly RetrievalHit[];
  readonly createdAt: string;
  /** The cache generation the search read before its hits; served only while it is current. */
  readonly generation?: number;
}

/** One small document per cached result, so eviction and counting never read the results. */
export interface CacheMarkerDoc {
  readonly recordKind: 'cache_marker';
  readonly tenantId: string;
  readonly cacheKey: string;
  readonly createdAt: string;
  readonly generation: number;
}

export interface CacheDepDoc {
  readonly recordKind: 'cache_dep';
  readonly tenantId: string;
  readonly cacheKey: string;
  readonly sourceId?: string;
  readonly actorId?: string;
  readonly scopeId?: string;
}

export interface CacheStatsDoc {
  readonly recordKind: 'cache_stats';
  readonly tenantId: string;
  readonly hits: number;
  readonly misses: number;
  readonly invalidations: number;
}

export type CacheDoc = CacheEntryDoc | CacheMarkerDoc | CacheDepDoc | CacheStatsDoc;

/** Counters a kit instance gathered and has not written yet, per tenant. */
export interface CacheStatsBuffer {
  /** This instance's stats document id. */
  readonly docId: string;
  readonly pending: Map<string, { hits: number; misses: number; invalidations: number }>;
  readonly lastFlushMs: Map<string, number>;
}

export interface RetrievalRuntime {
  readonly handles: RuntimeHandles;
  readonly cacheEnabled: boolean;
  readonly maxContextHits: number;
  readonly includeCandidatesInContext: boolean;
  readonly cacheTtlMs: number;
  readonly maxCacheEntries: number;
  readonly fusionStrategy: "rrf" | "max";
  readonly rrfK: number;
  readonly stats: CacheStatsBuffer;
}
