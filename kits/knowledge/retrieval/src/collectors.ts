import type { ContextBuildInput } from '@neusym/contract-executor';
import type { RetrievalPort } from '@neusym/contract-retrieval';
import type { ContextItem, KitInstance, RuntimeContext } from '@neusym/sdk';
import { isCandidateHit } from './helpers.js';
import type { RetrievalRuntime } from './types.js';

export function createRetrievalCollectors(rt: RetrievalRuntime, port: RetrievalPort): NonNullable<KitInstance['collectors']> {
  const { maxContextHits, includeCandidatesInContext } = rt;
  return {
    'retrieved-facts': async (
      ctx: RuntimeContext,
      input: ContextBuildInput
    ): Promise<readonly ContextItem[]> => {
      const query = input?.query?.trim();
      if (!query || maxContextHits <= 0) return [];
      // review #73: unverified candidate memory (claims, consolidations) stays out of context
      // unless configured in; an explicit retrieval.search still returns it, tagged. Fetch
      // extra so dropping candidates does not empty the slots.
      const res = await port.search(ctx, {
        query,
        limit: includeCandidatesInContext ? maxContextHits : maxContextHits * 3,
      });
      if (res.revoked) return [];
      const hits = includeCandidatesInContext
        ? res.hits
        : res.hits.filter((hit) => !isCandidateHit(hit)).slice(0, maxContextHits);
      return hits.map(
        (hit): ContextItem => ({
          id: `ret:${hit.id}`,
          source: `retrieval:${hit.source}`,
          tenantId: hit.tenantId,
          kind: 'retrieved_fact',
          content: {
            id: hit.id,
            ...(hit.title !== undefined ? { title: hit.title } : {}),
            ...(hit.sourceId !== undefined ? { sourceId: hit.sourceId } : {}),
            content: hit.content,
            score: hit.score,
          },
          tainted: true,
          meta: {
            fromCache: res.fromCache,
            hitId: hit.id,
            ...(hit.sourceId !== undefined ? { sourceId: hit.sourceId } : {}),
          },
        })
      );
    },
  };
}
