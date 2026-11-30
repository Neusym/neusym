import { EXECUTOR_POINTS } from '@neusym/contract-executor';
import { SEARCH_INDEX_CONTRACT } from '@neusym/contract-search-index';
import { INGESTION_EVENTS } from '@neusym/contract-ingestion';
import { LINEAGE_EVENTS } from '@neusym/contract-lineage';
import { MEMORY_EVENTS } from '@neusym/contract-memory';
import { RETRIEVAL_CONTRACT, RETRIEVAL_POINTS, RETRIEVAL_PORT } from '@neusym/contract-retrieval';
import { SCOPES_CONTRACT, SCOPES_EVENTS } from '@neusym/contract-scopes';
import type { KitDefinition } from '@neusym/sdk';
import { createRetrievalCollectors } from './collectors.js';
import { RETRIEVAL_KIT, STATS_DOC_ID } from './constants.js';
import { createRetrievalEvents } from './events.js';
import { createRetrievalPort } from './port.js';
import type { RetrievalRuntime } from './types.js';

export { RETRIEVAL_KIT } from './constants.js';

export const retrievalKit: KitDefinition = {
  manifest: RETRIEVAL_KIT,
  contracts: {
    ports: [RETRIEVAL_CONTRACT, SCOPES_CONTRACT, SEARCH_INDEX_CONTRACT],
    points: [...EXECUTOR_POINTS, ...RETRIEVAL_POINTS],
    events: [...SCOPES_EVENTS, ...INGESTION_EVENTS, ...LINEAGE_EVENTS, ...MEMORY_EVENTS],
  },
  create(handles, config) {
    const cacheEnabled = config.cacheEnabled as boolean;
    const maxContextHits = config.maxContextHits as number;
    const includeCandidatesInContext = config.includeCandidatesInContext as boolean;
    // review #75: a cached result is reused for at most cacheTtlSeconds (0: until invalidated),
    // and the tenant keeps at most maxCacheEntries results, evicting the oldest.
    const cacheTtlMs = (config.cacheTtlSeconds as number) * 1000;
    const maxCacheEntries = config.maxCacheEntries as number;
    const fusionStrategy = (config.fusionStrategy as 'rrf' | 'max' | undefined) ?? 'rrf';
    const rrfK = Math.max(1, (config.rrfK as number | undefined) ?? 60);

    const rt: RetrievalRuntime = {
      handles,
      cacheEnabled,
      maxContextHits,
      includeCandidatesInContext,
      cacheTtlMs,
      maxCacheEntries,
      fusionStrategy,
      rrfK,
      stats: { docId: `${STATS_DOC_ID}:${handles.ids.next('stats')}`, pending: new Map(), lastFlushMs: new Map() },
    };
    const port = createRetrievalPort(rt);

    return {
      ports: {
        [RETRIEVAL_PORT]: port,
      },
      collectors: createRetrievalCollectors(rt, port),
      events: createRetrievalEvents(rt),
    };
  },
};

export function createRetrievalKit(): KitDefinition {
  return retrievalKit;
}

export default retrievalKit;
