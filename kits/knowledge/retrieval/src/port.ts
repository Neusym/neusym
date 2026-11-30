import { isDocumentVisibleToScope } from '@neusym/contract-search-index';
import {
  POINT_RETRIEVAL_SEARCH,
  type RetrievalCacheStats,
  type RetrievalHit,
  type RetrievalPort,
  type RetrievalSearchInput,
  type RetrievalSearchResult,
} from '@neusym/contract-retrieval';
import { SCOPES_PORT, type ScopesPort } from '@neusym/contract-scopes';
import { stableHash, type RuntimeContext } from '@neusym/sdk';
import {
  bumpStats,
  countEntries,
  currentGeneration,
  invalidateKeysByFilter,
  isExpired,
  readStats,
  writeCacheEntry,
} from './cache.js';
import { CACHE_COLLECTION, CACHE_WRITE_FENCE, DEFAULT_LIMIT } from './constants.js';
import { scopeGroupsOf, stringList } from './helpers.js';
import type { CacheEntryDoc, RetrievalRuntime } from './types.js';

export function createRetrievalPort(rt: RetrievalRuntime): RetrievalPort {
  const { handles, cacheEnabled, fusionStrategy, rrfK } = rt;
  const port: RetrievalPort = {
    async search(ctx: RuntimeContext, input: RetrievalSearchInput): Promise<RetrievalSearchResult> {
      const scopes = handles.requirePort<ScopesPort>(SCOPES_PORT);
      let activeScopeIds: string[] = [];
      if (ctx.actorId) {
        const actorScopes = await scopes.listActorScopes(ctx, ctx.actorId);
        activeScopeIds = actorScopes
          .filter((s) => !s.revoked)
          .map((s) => s.id)
          .sort();
        if (actorScopes.length > 0 && activeScopeIds.length === 0) {
          await invalidateKeysByFilter(rt, ctx, { actorId: ctx.actorId });
          return { hits: [], fromCache: false, revoked: true };
        }
      }

      const query = input.query?.trim() ?? '';
      const limit = input.limit ?? DEFAULT_LIMIT;
      if (query.length === 0 || limit <= 0) {
        return { hits: [], fromCache: false, revoked: false };
      }

      const store = handles.storeFor(ctx);
      const cacheKey = `rc_${stableHash({
          query,
          limit,
          kinds: input.kinds ? [...input.kinds] : null,
          sourceIds: input.sourceIds ? [...input.sourceIds] : null,
          actorId: ctx.actorId ?? null,
          activeScopeIds,
        })}`;

      const generation = cacheEnabled ? await currentGeneration(rt, ctx) : 0;
      if (cacheEnabled && input.bypassCache !== true) {
        const cached = await store.get<CacheEntryDoc>(CACHE_COLLECTION, cacheKey);
        if (
          cached &&
          cached.data.recordKind === 'cache_entry' &&
          cached.data.tenantId === ctx.tenantId &&
          cached.data.generation === generation &&
          !isExpired(rt, ctx, cached.data)
        ) {
          await bumpStats(rt, ctx, { hits: 1 });
          return {
            hits: cached.data.hits,
            fromCache: true,
            revoked: false,
          };
        }
      }

      // Read before any hit is: an invalidation from here on refuses this search's cache write.
      const writeEpoch = cacheEnabled ? await store.getFenceEpoch(CACHE_WRITE_FENCE) : 0;
      const collected = await handles.runContextPipeline(
        POINT_RETRIEVAL_SEARCH,
        ctx,
        {
          query,
          limit,
          ...(input.kinds !== undefined ? { kinds: input.kinds } : {}),
          ...(input.sourceIds !== undefined ? { sourceIds: input.sourceIds } : {}),
        },
        []
      );

      const byRetriever = new Map<string, Map<string, RetrievalHit>>();
      for (const item of collected) {
        if (item.tenantId !== ctx.tenantId) continue;
        const meta = item.meta ?? {};
        // Z12 in depth: every retriever filters by the caller's scopes, and so does retrieval, so a
        // retriever that forgets to never hands a caller a hit its scopes do not admit.
        if (
          !isDocumentVisibleToScope(
            {
              allowedScopes: stringList(meta.allowedScopes),
              allowedActors: stringList(meta.allowedActors),
              requiredScopeSets: scopeGroupsOf(meta),
            },
            { ...(ctx.actorId !== undefined ? { actorId: ctx.actorId } : {}), activeScopeIds, revoked: false }
          )
        ) {
          continue;
        }
        const score = typeof meta.score === 'number' && Number.isFinite(meta.score) ? meta.score : 1;
        const sourceId = typeof meta.sourceId === 'string' ? meta.sourceId : undefined;
        // The requested kinds and sources hold as the limit does, even for a retriever that ignores them.
        if (input.kinds !== undefined && !input.kinds.includes(item.kind)) continue;
        if (input.sourceIds !== undefined && (sourceId === undefined || !input.sourceIds.includes(sourceId))) continue;
        const title = typeof meta.title === 'string' ? meta.title : undefined;
        const allowedScopes = Array.isArray(meta.allowedScopes)
          ? (meta.allowedScopes.filter((s) => typeof s === 'string') as string[])
          : undefined;
        const content =
          typeof item.content === 'string' ? item.content : stableHash(item.content);
        const candidate: RetrievalHit = {
          id: item.id,
          tenantId: item.tenantId,
          source: item.source,
          kind: item.kind,
          ...(sourceId !== undefined ? { sourceId } : {}),
          ...(title !== undefined ? { title } : {}),
          content: typeof item.content === 'string' ? item.content : JSON.stringify(item.content) || content,
          score,
          ...(allowedScopes !== undefined ? { allowedScopes } : {}),
          ...(item.meta !== undefined ? { metadata: structuredClone(item.meta) } : {}),
        };
        const retrieverKey =
          typeof meta.retriever === 'string' && meta.retriever.length > 0 ? meta.retriever : item.source;
        let group = byRetriever.get(retrieverKey);
        if (!group) {
          group = new Map<string, RetrievalHit>();
          byRetriever.set(retrieverKey, group);
        }
        const prev = group.get(candidate.id);
        if (!prev || candidate.score > prev.score) {
          group.set(candidate.id, candidate);
        }
      }

      let hits: RetrievalHit[];
      if (fusionStrategy === 'rrf' && byRetriever.size >= 2) {
        // Reciprocal Rank Fusion over already scope-filtered visible results (Z11-Z12: hidden
        // documents never shift visible ranks or RRF scores).
        const fused = new Map<
          string,
          { hit: RetrievalHit; rrfScore: number; rawMaxScore: number; retrievers: Set<string> }
        >();
        for (const [retrieverKey, group] of byRetriever.entries()) {
          const ranked = [...group.values()].sort(
            (a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
          );
          for (let idx = 0; idx < ranked.length; idx++) {
            const hit = ranked[idx]!;
            const contribution = 1 / (rrfK + idx + 1);
            const existing = fused.get(hit.id);
            if (!existing) {
              fused.set(hit.id, {
                hit,
                rrfScore: contribution,
                rawMaxScore: hit.score,
                retrievers: new Set([retrieverKey]),
              });
            } else {
              existing.rrfScore += contribution;
              existing.retrievers.add(retrieverKey);
              if (hit.score > existing.rawMaxScore) {
                existing.rawMaxScore = hit.score;
                existing.hit = hit;
              }
            }
          }
        }
        hits = [...fused.values()]
          .sort((a, b) => b.rrfScore - a.rrfScore || (a.hit.id < b.hit.id ? -1 : a.hit.id > b.hit.id ? 1 : 0))
          .slice(0, limit)
          .map((entry): RetrievalHit => ({
            ...entry.hit,
            score: Math.round(entry.rrfScore * 1e9) / 1e9,
            metadata: {
              ...(entry.hit.metadata ?? {}),
              fusion: 'rrf',
              retrievers: [...entry.retrievers].sort(),
            },
          }));
      } else {
        const byId = new Map<string, RetrievalHit>();
        for (const group of byRetriever.values()) {
          for (const candidate of group.values()) {
            const prev = byId.get(candidate.id);
            if (!prev || candidate.score > prev.score) {
              byId.set(candidate.id, candidate);
            }
          }
        }
        hits = [...byId.values()]
          .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
          .slice(0, limit);
      }

      await bumpStats(rt, ctx, { misses: 1 });

      if (cacheEnabled) {
        await writeCacheEntry(rt, ctx, {
          cacheKey,
          query,
          hits,
          generation,
          writeEpoch,
          sourceIds: input.sourceIds ?? [],
          activeScopeIds,
        });
      }

      return { hits, fromCache: false, revoked: false };
    },

    async invalidateCache(
      ctx: RuntimeContext,
      filter?: { readonly sourceId?: string; readonly actorId?: string; readonly scopeId?: string }
    ): Promise<number> {
      return invalidateKeysByFilter(rt, ctx, filter, { count: true });
    },

    async getCacheStats(ctx: RuntimeContext): Promise<RetrievalCacheStats> {
      const stats = await readStats(rt, ctx);
      return { entries: await countEntries(rt, ctx), ...stats };
    },
  };
  return port;
}
