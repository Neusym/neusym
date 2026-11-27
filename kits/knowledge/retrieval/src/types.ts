import type { RetrievalHit } from '@nsym/contract-retrieval';
import type { RuntimeHandles } from '@nsym/sdk';

export interface CacheEntryDoc {
  readonly recordKind: 'cache_entry';
  readonly tenantId: string;
  readonly cacheKey: string;
  readonly query: string;
  readonly actorId?: string;
  readonly hits: readonly RetrievalHit[];
  readonly createdAt: string;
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

export interface RetrievalRuntime {
  readonly handles: RuntimeHandles;
  readonly cacheEnabled: boolean;
  readonly maxContextHits: number;
  readonly includeCandidatesInContext: boolean;
  readonly cacheTtlMs: number;
  readonly maxCacheEntries: number;
  readonly fusionStrategy: "rrf" | "max";
  readonly rrfK: number;
}
