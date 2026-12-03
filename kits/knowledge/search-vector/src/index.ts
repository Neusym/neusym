import { EMBEDDING_CONTRACT } from '@neusym/contract-embedding';
import { SEARCH_INDEX_CONTRACT } from '@neusym/contract-search-index';
import { INGESTION_EVENTS } from '@neusym/contract-ingestion';
import { JOBS_CONTRACT, JOBS_PORT, type JobsPort } from '@neusym/contract-jobs';
import { LINEAGE_EVENTS } from '@neusym/contract-lineage';
import { MEMORY_EVENTS } from '@neusym/contract-memory';
import { RETRIEVAL_CONTRACT, RETRIEVAL_POINTS } from '@neusym/contract-retrieval';
import { SCOPES_CONTRACT } from '@neusym/contract-scopes';
import { TOOLS_CONTRACT } from '@neusym/contract-tools';
import type { KitDefinition } from '@neusym/sdk';
import { createSearchVectorCollectors } from './collectors.js';
import { EMBED_JOB_KIND, SEARCH_VECTOR_KIT } from './constants.js';
import { createSearchVectorEvents } from './events.js';
import { runEmbedJob } from './jobs.js';
import { registerSearchVectorTools } from './tools.js';
import type { EmbedJobPayload, SearchVectorRuntime } from './types.js';

export { SEARCH_VECTOR_KIT } from './constants.js';

export const searchVectorKit: KitDefinition = {
  manifest: SEARCH_VECTOR_KIT,
  contracts: {
    ports: [EMBEDDING_CONTRACT, SEARCH_INDEX_CONTRACT, SCOPES_CONTRACT, TOOLS_CONTRACT, JOBS_CONTRACT, RETRIEVAL_CONTRACT],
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
      jobs: {},
    };
    return {
      collectors: createSearchVectorCollectors(rt),

      events: createSearchVectorEvents(rt),

      start() {
        // Embedding waits on embedding@1, so it runs in a worker's job, not in the event handler.
        const jobs = handles.getPort<JobsPort>(JOBS_PORT);
        if (jobs) {
          const token = jobs.registerRunner<EmbedJobPayload>(EMBED_JOB_KIND, (ctx, job) => runEmbedJob(rt, ctx, job));
          rt.jobs.deferral = { port: jobs, token };
        }
        return registerSearchVectorTools(rt);
      },

      stop() {
        const deferral = rt.jobs.deferral;
        if (deferral) deferral.port.release(deferral.token);
      },
    };
  },
};

export function createSearchVectorKit(): KitDefinition {
  return searchVectorKit;
}

export default searchVectorKit;
