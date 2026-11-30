import { EMBEDDING_CONTRACT } from '@neusym/contract-embedding';
import { SEARCH_INDEX_CONTRACT } from '@neusym/contract-search-index';
import { INGESTION_EVENTS } from '@neusym/contract-ingestion';
import { LINEAGE_EVENTS } from '@neusym/contract-lineage';
import { MEMORY_EVENTS } from '@neusym/contract-memory';
import { RETRIEVAL_POINTS } from '@neusym/contract-retrieval';
import { SCOPES_CONTRACT } from '@neusym/contract-scopes';
import { TOOLS_CONTRACT } from '@neusym/contract-tools';
import type { KitDefinition } from '@neusym/sdk';
import { createSearchVectorCollectors } from './collectors.js';
import { SEARCH_VECTOR_KIT } from './constants.js';
import { createSearchVectorEvents } from './events.js';
import { registerSearchVectorTools } from './tools.js';
import type { SearchVectorRuntime } from './types.js';

export { SEARCH_VECTOR_KIT } from './constants.js';

export const searchVectorKit: KitDefinition = {
  manifest: SEARCH_VECTOR_KIT,
  contracts: {
    ports: [EMBEDDING_CONTRACT, SEARCH_INDEX_CONTRACT, SCOPES_CONTRACT, TOOLS_CONTRACT],
    points: [...RETRIEVAL_POINTS],
    events: [...INGESTION_EVENTS, ...LINEAGE_EVENTS, ...MEMORY_EVENTS],
  },
  create(handles, config) {
    const minSimilarity = (config.minSimilarity as number | undefined) ?? 0.15;
    const maxScanDocs = (config.maxScanDocs as number | undefined) ?? 5000;
    const configuredModel = config.model as string | undefined;

    const rt: SearchVectorRuntime = {
      handles,
      minSimilarity,
      maxScanDocs,
      configuredModel,
    };
    return {
      collectors: createSearchVectorCollectors(rt),

      events: createSearchVectorEvents(rt),

      start() {
        return registerSearchVectorTools(rt);
      },
    };
  },
};

export function createSearchVectorKit(): KitDefinition {
  return searchVectorKit;
}

export default searchVectorKit;
