import { isDocumentVisibleToScope } from '@nsym/contract-index';
import {
  POINT_RETRIEVAL_SEARCH,
  type RetrievalCacheStats,
  type RetrievalHit,
  type RetrievalPort,
  type RetrievalSearchInput,
  type RetrievalSearchResult,
} from '@nsym/contract-retrieval';
import { SCOPES_PORT, type ScopesPort } from '@nsym/contract-scopes';
import { stableHash, type RuntimeContext, type StoredDoc, type WriteOp } from '@nsym/sdk';
import { bumpStats, invalidateKeysByFilter, isExpired } from './cache.js';
import { CACHE_COLLECTION, CACHE_WRITE_FENCE, DEFAULT_LIMIT, STATS_DOC_ID } from './constants.js';
import { isCasConflict, isFenceStale, scopeGroupsOf, stringList } from './helpers.js';
import type { CacheDepDoc, CacheEntryDoc, CacheStatsDoc, RetrievalRuntime } from './types.js';

export function createRetrievalPort(rt: RetrievalRuntime): RetrievalPort {
  const { handles, cacheEnabled, maxCacheEntries, fusionStrategy, rrfK } = rt;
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

      if (cacheEnabled && input.bypassCache !== true) {
        const cached = await store.get<CacheEntryDoc>(CACHE_COLLECTION, cacheKey);
        if (
          cached &&
          cached.data.recordKind === 'cache_entry' &&
          cached.data.tenantId === ctx.tenantId &&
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
        const existingDocs = await store.query<CacheEntryDoc | CacheDepDoc | CacheStatsDoc>(CACHE_COLLECTION, {
          index: 'by_tenant',
          values: [ctx.tenantId],
        });
        const writes: WriteOp[] = [];
        for (const d of existingDocs) {
          if (d.data.recordKind === 'cache_dep' && d.data.cacheKey === cacheKey) {
            writes.push({
              kind: 'delete',
              collection: CACHE_COLLECTION,
              id: d.id,
              expectedVersion: d.version,
            });
          }
        }
        const existingEntry = existingDocs.find(
          (d): d is StoredDoc<CacheEntryDoc> => d.id === cacheKey && d.data.recordKind === 'cache_entry'
        );

        // Make room for this entry: evict the oldest others (and their dependencies).
        const otherEntries = existingDocs
          .filter(
            (d): d is StoredDoc<CacheEntryDoc> => d.data.recordKind === 'cache_entry' && d.id !== cacheKey
          )
          .sort((a, b) =>
            a.data.createdAt < b.data.createdAt
              ? -1
              : a.data.createdAt > b.data.createdAt
                ? 1
                : a.id < b.id
                  ? -1
                  : a.id > b.id
                    ? 1
                    : 0
          );
        const evicted = new Set(
          otherEntries
            .slice(0, Math.max(0, otherEntries.length - (maxCacheEntries - 1)))
            .map((d) => d.data.cacheKey)
        );
        if (evicted.size > 0) {
          for (const d of existingDocs) {
            if (d.data.recordKind === 'cache_stats' || !evicted.has(d.data.cacheKey)) continue;
            writes.push({
              kind: 'delete',
              collection: CACHE_COLLECTION,
              id: d.id,
              expectedVersion: d.version,
            });
          }
        }
        const entryDoc: CacheEntryDoc = {
          recordKind: 'cache_entry',
          tenantId: ctx.tenantId,
          cacheKey,
          query,
          ...(ctx.actorId !== undefined ? { actorId: ctx.actorId } : {}),
          hits,
          createdAt: ctx.nowIso(),
        };
        writes.push({
          kind: 'put',
          collection: CACHE_COLLECTION,
          id: cacheKey,
          data: entryDoc as unknown as Record<string, unknown>,
          expectedVersion: existingEntry?.version ?? 0,
        });

        const sourceIdsToTrack = new Set<string>(input.sourceIds ?? []);
        const scopeIdsToTrack = new Set<string>(activeScopeIds);
        for (const h of hits) {
          sourceIdsToTrack.add(h.id);
          if (h.sourceId) sourceIdsToTrack.add(h.sourceId);
          for (const s of h.allowedScopes ?? []) scopeIdsToTrack.add(s);
        }

        let depIdx = 0;
        if (ctx.actorId) {
          const dep: CacheDepDoc = {
            recordKind: 'cache_dep',
            tenantId: ctx.tenantId,
            cacheKey,
            actorId: ctx.actorId,
          };
          writes.push({
            kind: 'put',
            collection: CACHE_COLLECTION,
            id: `${cacheKey}:dep:${depIdx++}`,
            data: dep as unknown as Record<string, unknown>,
          });
        }
        for (const srcId of sourceIdsToTrack) {
          const dep: CacheDepDoc = {
            recordKind: 'cache_dep',
            tenantId: ctx.tenantId,
            cacheKey,
            sourceId: srcId,
          };
          writes.push({
            kind: 'put',
            collection: CACHE_COLLECTION,
            id: `${cacheKey}:dep:${depIdx++}`,
            data: dep as unknown as Record<string, unknown>,
          });
        }
        for (const scopeId of scopeIdsToTrack) {
          const dep: CacheDepDoc = {
            recordKind: 'cache_dep',
            tenantId: ctx.tenantId,
            cacheKey,
            scopeId,
          };
          writes.push({
            kind: 'put',
            collection: CACHE_COLLECTION,
            id: `${cacheKey}:dep:${depIdx++}`,
            data: dep as unknown as Record<string, unknown>,
          });
        }

        try {
          await store.commit({ writes, fence: { scope: CACHE_WRITE_FENCE, epoch: writeEpoch } });
        } catch (err) {
          // review #75: another search wrote or evicted these cache documents first. Or an
          // invalidation ran while this search read its hits, which may be stale now. The cache is
          // best-effort; this search's hits stand, and a later search caches afresh.
          if (!isCasConflict(err) && !isFenceStale(err)) throw err;
        }
      }

      return { hits, fromCache: false, revoked: false };
    },

    async invalidateCache(
      ctx: RuntimeContext,
      filter?: { readonly sourceId?: string; readonly actorId?: string; readonly scopeId?: string }
    ): Promise<number> {
      return invalidateKeysByFilter(rt, ctx, filter);
    },

    async getCacheStats(ctx: RuntimeContext): Promise<RetrievalCacheStats> {
      const store = handles.storeFor(ctx);
      const all = await store.query<CacheEntryDoc | CacheDepDoc | CacheStatsDoc>(CACHE_COLLECTION, {
        index: 'by_tenant',
        values: [ctx.tenantId],
      });
      const entries = all.filter((d) => d.data.recordKind === 'cache_entry').length;
      const stats = all.find((d) => d.id === STATS_DOC_ID)?.data as CacheStatsDoc | undefined;
      return {
        entries,
        hits: stats?.hits ?? 0,
        misses: stats?.misses ?? 0,
        invalidations: stats?.invalidations ?? 0,
      };
    },
  };
  return port;
}
