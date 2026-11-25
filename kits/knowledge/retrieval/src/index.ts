import { EXECUTOR_POINTS, type ContextBuildInput } from '@nsym/contract-executor';
import { INDEX_CONTRACT, isDocumentVisibleToScope } from '@nsym/contract-index';
import {
  EVENT_SOURCE_CHANGED,
  INGESTION_EVENTS,
  type SourceChangedPayload,
} from '@nsym/contract-ingestion';
import {
  EVENT_DERIVED_INVALIDATED,
  LINEAGE_EVENTS,
  type DerivedInvalidatedPayload,
} from '@nsym/contract-lineage';
import {
  EVENT_MEMORY_CHANGED,
  MEMORY_EVENTS,
  memoryIndexDocId,
  type MemoryChangedPayload,
} from '@nsym/contract-memory';
import {
  POINT_RETRIEVAL_SEARCH,
  RETRIEVAL_CONTRACT,
  RETRIEVAL_POINTS,
  RETRIEVAL_PORT,
  type RetrievalCacheStats,
  type RetrievalHit,
  type RetrievalPort,
  type RetrievalSearchInput,
  type RetrievalSearchResult,
} from '@nsym/contract-retrieval';
import {
  EVENT_SCOPE_REVOKED,
  SCOPES_CONTRACT,
  SCOPES_EVENTS,
  SCOPES_PORT,
  type ScopeRevokedPayload,
  type ScopesPort,
} from '@nsym/contract-scopes';
import {
  StoreError,
  stableHash,
  type ContextItem,
  type KitDefinition,
  type KitManifest,
  type RuntimeContext,
  type StoredDoc,
  type WriteOp,
} from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const RETRIEVAL_KIT: KitManifest = kitJson as KitManifest;

const CACHE_COLLECTION = 'retrieval_cache' as const;

function isCasConflict(err: unknown): boolean {
  return err instanceof StoreError && err.code === 'CAS_CONFLICT';
}
const STATS_DOC_ID = '__stats__' as const;

const stringList = (value: unknown): string[] | undefined =>
  Array.isArray(value) ? value.filter((s): s is string => typeof s === 'string') : undefined;

/** The scope groups a hit carries: its own, or those of the index document it came from. */
const scopeGroupsOf = (meta: Record<string, unknown>): string[][] | undefined => {
  const nested = meta.metadata as Record<string, unknown> | undefined;
  const raw = Array.isArray(meta.requiredScopeSets)
    ? meta.requiredScopeSets
    : nested && typeof nested === 'object' && Array.isArray(nested.requiredScopeSets)
      ? nested.requiredScopeSets
      : undefined;
  return raw?.map((group) => stringList(group) ?? []);
};
const DEFAULT_LIMIT = 20;

/**
 * Whether a hit is unverified candidate memory, as its retriever's metadata or the index document's
 * metadata it carries (`metadata.metadata`) says: `candidate: true`, `candidateOnly: true`, or a
 * `claimStatus` other than "verified". The last covers memory documents indexed before the
 * `candidate` flag existed.
 */
function isCandidateHit(hit: RetrievalHit): boolean {
  const says = (meta: unknown): boolean => {
    if (typeof meta !== 'object' || meta === null) return false;
    const m = meta as { candidate?: unknown; candidateOnly?: unknown; claimStatus?: unknown };
    return (
      m.candidate === true ||
      m.candidateOnly === true ||
      (typeof m.claimStatus === 'string' && m.claimStatus !== 'verified')
    );
  };
  const meta = hit.metadata ?? {};
  return says(meta) || says(meta.metadata);
}

interface CacheEntryDoc {
  readonly recordKind: 'cache_entry';
  readonly tenantId: string;
  readonly cacheKey: string;
  readonly query: string;
  readonly actorId?: string;
  readonly hits: readonly RetrievalHit[];
  readonly createdAt: string;
}

interface CacheDepDoc {
  readonly recordKind: 'cache_dep';
  readonly tenantId: string;
  readonly cacheKey: string;
  readonly sourceId?: string;
  readonly actorId?: string;
  readonly scopeId?: string;
}

interface CacheStatsDoc {
  readonly recordKind: 'cache_stats';
  readonly tenantId: string;
  readonly hits: number;
  readonly misses: number;
  readonly invalidations: number;
}

export const retrievalKit: KitDefinition = {
  manifest: RETRIEVAL_KIT,
  contracts: {
    ports: [RETRIEVAL_CONTRACT, SCOPES_CONTRACT, INDEX_CONTRACT],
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
    const isExpired = (ctx: RuntimeContext, entry: CacheEntryDoc): boolean => {
      if (cacheTtlMs <= 0) return false;
      const createdMs = Date.parse(entry.createdAt);
      return !Number.isFinite(createdMs) || ctx.nowMs() - createdMs >= cacheTtlMs;
    };

    const bumpStats = async (
      ctx: RuntimeContext,
      delta: Partial<Pick<CacheStatsDoc, 'hits' | 'misses' | 'invalidations'>>
    ): Promise<void> => {
      const store = handles.storeFor(ctx);
      for (let attempt = 0; attempt < 5; attempt++) {
        const existing = await store.get<CacheStatsDoc>(CACHE_COLLECTION, STATS_DOC_ID);
        const cur: CacheStatsDoc = existing?.data ?? {
          recordKind: 'cache_stats',
          tenantId: ctx.tenantId,
          hits: 0,
          misses: 0,
          invalidations: 0,
        };
        const next: CacheStatsDoc = {
          recordKind: 'cache_stats',
          tenantId: ctx.tenantId,
          hits: cur.hits + (delta.hits ?? 0),
          misses: cur.misses + (delta.misses ?? 0),
          invalidations: cur.invalidations + (delta.invalidations ?? 0),
        };
        try {
          await store.commit({
            writes: [
              {
                kind: 'put',
                collection: CACHE_COLLECTION,
                id: STATS_DOC_ID,
                data: next as unknown as Record<string, unknown>,
                expectedVersion: existing?.version ?? 0,
              },
            ],
          });
          return;
        } catch (err) {
          if (!isCasConflict(err)) throw err;
          // The counters are advisory: one still contended after five tries is dropped, never
          // failing the search or invalidation that counted it.
          if (attempt === 4) return;
        }
      }
    };

    const deleteCacheKeys = async (
      ctx: RuntimeContext,
      cacheKeys: ReadonlySet<string>
    ): Promise<number> => {
      if (cacheKeys.size === 0) return 0;
      const store = handles.storeFor(ctx);
      const all = await store.query<CacheEntryDoc | CacheDepDoc | CacheStatsDoc>(CACHE_COLLECTION, {
        index: 'by_tenant',
        values: [ctx.tenantId],
      });
      const writes: WriteOp[] = [];
      let entriesRemoved = 0;
      for (const doc of all) {
        if (doc.data.recordKind === 'cache_stats') continue;
        if (!cacheKeys.has(doc.data.cacheKey)) continue;
        if (doc.data.recordKind === 'cache_entry') entriesRemoved++;
        writes.push({
          kind: 'delete',
          collection: CACHE_COLLECTION,
          id: doc.id,
          expectedVersion: doc.version,
        });
      }
      if (writes.length > 0) {
        await store.commit({ writes });
        await bumpStats(ctx, { invalidations: entriesRemoved > 0 ? entriesRemoved : 1 });
      }
      return entriesRemoved;
    };

    const invalidateKeysByFilter = async (
      ctx: RuntimeContext,
      filter?: { readonly sourceId?: string; readonly actorId?: string; readonly scopeId?: string }
    ): Promise<number> => {
      const store = handles.storeFor(ctx);
      const cacheKeys = new Set<string>();

      if (!filter || (!filter.sourceId && !filter.actorId && !filter.scopeId)) {
        const all = await store.query<CacheEntryDoc | CacheDepDoc | CacheStatsDoc>(CACHE_COLLECTION, {
          index: 'by_tenant',
          values: [ctx.tenantId],
        });
        for (const d of all) {
          if (d.data.recordKind === 'cache_entry') cacheKeys.add(d.data.cacheKey);
        }
        return deleteCacheKeys(ctx, cacheKeys);
      }

      const collectIndex = async (indexName: string, val: string): Promise<void> => {
        const docs = await store.query<CacheEntryDoc | CacheDepDoc>(CACHE_COLLECTION, {
          index: indexName,
          values: [val],
        });
        for (const d of docs) {
          if (d.data.recordKind !== 'cache_entry' && d.data.recordKind !== 'cache_dep') continue;
          cacheKeys.add(d.data.cacheKey);
        }
      };

      if (filter.sourceId) await collectIndex('by_source', filter.sourceId);
      if (filter.actorId) await collectIndex('by_actor', filter.actorId);
      if (filter.scopeId) await collectIndex('by_scope', filter.scopeId);
      return deleteCacheKeys(ctx, cacheKeys);
    };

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
            await invalidateKeysByFilter(ctx, { actorId: ctx.actorId });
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
            !isExpired(ctx, cached.data)
          ) {
            await bumpStats(ctx, { hits: 1 });
            return {
              hits: cached.data.hits,
              fromCache: true,
              revoked: false,
            };
          }
        }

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

        await bumpStats(ctx, { misses: 1 });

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
            await store.commit({ writes });
          } catch (err) {
            // review #75: another search wrote or evicted these cache documents first. The cache is
            // best-effort; this search's hits stand, and a later search caches them again.
            if (!isCasConflict(err)) throw err;
          }
        }

        return { hits, fromCache: false, revoked: false };
      },

      async invalidateCache(
        ctx: RuntimeContext,
        filter?: { readonly sourceId?: string; readonly actorId?: string; readonly scopeId?: string }
      ): Promise<number> {
        return invalidateKeysByFilter(ctx, filter);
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

    return {
      ports: {
        [RETRIEVAL_PORT]: port,
      },
      collectors: {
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
      },
      events: {
        [EVENT_SCOPE_REVOKED]: async (event, ctx) => {
          const payload = event.payload as ScopeRevokedPayload | undefined;
          if (!payload) return;
          await invalidateKeysByFilter(ctx, {
            ...(payload.scopeId ? { scopeId: payload.scopeId } : {}),
            ...(payload.actorId ? { actorId: payload.actorId } : {}),
          });
        },

        [EVENT_SOURCE_CHANGED]: async (event, ctx) => {
          const payload = event.payload as SourceChangedPayload | undefined;
          if (!payload?.sourceId) return;
          // review #75: a new source can match any cached query, including one cached as empty.
          if (payload.action === 'added') {
            await invalidateKeysByFilter(ctx);
            return;
          }
          if (payload.action !== 'updated' && payload.action !== 'deleted') return;
          await invalidateKeysByFilter(ctx, { sourceId: payload.sourceId });
        },

        // review #74: a claim changed through memory@1 directly (invalidated, verified, updated)
        // evicts every result that cached it; a new claim can match any cached query.
        [EVENT_MEMORY_CHANGED]: async (event, ctx) => {
          const payload = event.payload as MemoryChangedPayload | undefined;
          if (!payload?.claimId) return;
          if (payload.action === 'added') {
            await invalidateKeysByFilter(ctx);
            return;
          }
          await invalidateKeysByFilter(ctx, { sourceId: memoryIndexDocId(payload.claimId) });
        },

        [EVENT_DERIVED_INVALIDATED]: async (event, ctx) => {
          const payload = event.payload as DerivedInvalidatedPayload | undefined;
          if (!payload) return;
          if (payload.sourceId) {
            await invalidateKeysByFilter(ctx, { sourceId: payload.sourceId });
          }
          for (const derivedId of payload.derivedIds ?? []) {
            await invalidateKeysByFilter(ctx, { sourceId: derivedId });
            // A derived memory claim is cached under its index document id (review #74).
            await invalidateKeysByFilter(ctx, { sourceId: memoryIndexDocId(derivedId) });
          }
        },
      },
    };
  },
};

export function createRetrievalKit(): KitDefinition {
  return retrievalKit;
}

export default retrievalKit;
