import {
  SEARCH_INDEX_CONTRACT,
  SEARCH_INDEX_PORT,
  type SearchIndexKitPort,
  type SearchIndexScopeFilter,
} from '@neusym/contract-search-index';
import {
  EVENT_SOURCE_CHANGED,
  INGESTION_EVENTS,
  type SourceChangedPayload,
} from '@neusym/contract-ingestion';
import { RETRIEVAL_POINTS, type RetrievalSearchInput } from '@neusym/contract-retrieval';
import { SCOPES_CONTRACT, SCOPES_PORT, type ScopesPort } from '@neusym/contract-scopes';
import type { ContextItem, KitDefinition, KitManifest, RuntimeContext } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const SEARCH_KEYWORD_KIT: KitManifest = kitJson as KitManifest;

export const searchKeywordKit: KitDefinition = {
  manifest: SEARCH_KEYWORD_KIT,
  contracts: {
    ports: [SEARCH_INDEX_CONTRACT, SCOPES_CONTRACT],
    points: [...RETRIEVAL_POINTS],
    events: [...INGESTION_EVENTS],
  },
  create(handles) {
    return {
      collectors: {
        'keyword-search': async (
          ctx: RuntimeContext,
          input: RetrievalSearchInput
        ): Promise<readonly ContextItem[]> => {
          const query = input?.query?.trim();
          if (!query) return [];

          const scopes = handles.requirePort<ScopesPort>(SCOPES_PORT);
          const index = handles.requirePort<SearchIndexKitPort>(SEARCH_INDEX_PORT);

          let scopeFilter: SearchIndexScopeFilter | undefined;
          if (ctx.actorId) {
            const actorScopes = await scopes.listActorScopes(ctx, ctx.actorId);
            const active = actorScopes.filter((s) => !s.revoked).map((s) => s.id);
            if (actorScopes.length > 0 && active.length === 0) {
              return [];
            }
            scopeFilter = {
              actorId: ctx.actorId,
              activeScopeIds: active,
              revoked: false,
            };
          }

          const hits = await index.search(ctx, {
            tenantId: ctx.tenantId,
            query,
            limit: input.limit,
            kinds: input.kinds,
            sourceIds: input.sourceIds,
            scope: scopeFilter,
          });

          return hits.map(
            (hit): ContextItem => ({
              id: hit.id,
              source: 'retrieval:keyword',
              tenantId: hit.tenantId,
              kind: hit.kind,
              content: hit.text,
              tainted: true,
              meta: {
                score: hit.score,
                ...(hit.sourceId !== undefined ? { sourceId: hit.sourceId } : {}),
                ...(hit.title !== undefined ? { title: hit.title } : {}),
                ...(hit.allowedScopes !== undefined ? { allowedScopes: hit.allowedScopes } : {}),
                ...(hit.metadata !== undefined ? { metadata: hit.metadata } : {}),
                retriever: SEARCH_KEYWORD_KIT.id,
              },
            })
          );
        },
      },
      events: {
        [EVENT_SOURCE_CHANGED]: async (event, ctx) => {
          const payload = event.payload as SourceChangedPayload | undefined;
          if (!payload?.sourceId || payload.action !== 'deleted') return;
          const index = handles.requirePort<SearchIndexKitPort>(SEARCH_INDEX_PORT);
          await index.deleteBySource(ctx, ctx.tenantId, payload.sourceId);
        },
      },
    };
  },
};

export function createSearchKeywordKit(): KitDefinition {
  return searchKeywordKit;
}

export default searchKeywordKit;
