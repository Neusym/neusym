import type { RetrievalSearchInput } from '@nsym/contract-retrieval';
import type { ContextItem, KitInstance, RuntimeContext } from '@nsym/sdk';
import { executeVectorSearch } from './search.js';
import type { SearchVectorRuntime } from './types.js';

export function createSearchVectorCollectors(rt: SearchVectorRuntime): NonNullable<KitInstance['collectors']> {
  return {
    'vector-search': async (
      ctx: RuntimeContext,
      input: RetrievalSearchInput
    ): Promise<readonly ContextItem[]> =>
      executeVectorSearch(rt, ctx, {
        query: input?.query ?? '',
        limit: input?.limit,
        kinds: input?.kinds,
        sourceIds: input?.sourceIds,
      }),
  };
}
