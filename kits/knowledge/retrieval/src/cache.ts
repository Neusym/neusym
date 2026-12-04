import type { RetrievalHit } from '@neusym/contract-retrieval';
import { withCasRetry } from '@neusym/lib-kit-helpers';
import type { RuntimeContext, StoredDoc, WriteOp } from '@neusym/sdk';
import {
  CACHE_COLLECTION,
  CACHE_GENERATION_FENCE,
  CACHE_WRITE_FENCE,
  STATS_FLUSH_INTERVAL_MS,
} from './constants.js';
import { compareCacheMarkers, isCasConflict, isFenceStale, markerDocId } from './helpers.js';
import type {
  CacheDepDoc,
  CacheDoc,
  CacheEntryDoc,
  CacheMarkerDoc,
  CacheStatsDoc,
  RetrievalRuntime,
} from './types.js';

type StatsDelta = Partial<Pick<CacheStatsDoc, 'hits' | 'misses' | 'invalidations'>>;

export const isExpired = (rt: RetrievalRuntime, ctx: RuntimeContext, entry: CacheEntryDoc): boolean => {
  const { cacheTtlMs } = rt;
  if (cacheTtlMs <= 0) return false;
  const createdMs = Date.parse(entry.createdAt);
  return !Number.isFinite(createdMs) || ctx.nowMs() - createdMs >= cacheTtlMs;
};

/**
 * The tenant's cache generation. Retiring the whole cache advances it, and an entry is served only
 * while it carries the current one, so a tenant-wide invalidation deletes nothing.
 */
export const currentGeneration = (rt: RetrievalRuntime, ctx: RuntimeContext): Promise<number> =>
  rt.handles.storeFor(ctx).getFenceEpoch(CACHE_GENERATION_FENCE);

/**
 * Counts hits, misses and invalidations in this kit instance's buffer and writes them to the
 * instance's own stats document at most once per `STATS_FLUSH_INTERVAL_MS` per tenant (always with
 * `flush`). A cache hit no longer writes a document shared by every search of the tenant; the
 * counters stay advisory: a write still contended after five tries is dropped.
 */
export const bumpStats = async (
  rt: RetrievalRuntime,
  ctx: RuntimeContext,
  delta: StatsDelta,
  opts: { readonly flush?: boolean } = {}
): Promise<void> => {
  const { stats } = rt;
  const tenantId = ctx.tenantId;
  const pending = stats.pending.get(tenantId) ?? { hits: 0, misses: 0, invalidations: 0 };
  pending.hits += delta.hits ?? 0;
  pending.misses += delta.misses ?? 0;
  pending.invalidations += delta.invalidations ?? 0;
  stats.pending.set(tenantId, pending);
  const last = stats.lastFlushMs.get(tenantId);
  if (opts.flush !== true && last !== undefined && ctx.nowMs() - last < STATS_FLUSH_INTERVAL_MS) return;
  if (pending.hits + pending.misses + pending.invalidations === 0) return;
  stats.pending.delete(tenantId);
  stats.lastFlushMs.set(tenantId, ctx.nowMs());

  const store = rt.handles.storeFor(ctx);
  for (let attempt = 0; attempt < 5; attempt++) {
    const existing = await store.get<CacheStatsDoc>(CACHE_COLLECTION, stats.docId);
    const cur = existing?.data;
    const next: CacheStatsDoc = {
      recordKind: 'cache_stats',
      tenantId,
      hits: (cur?.hits ?? 0) + pending.hits,
      misses: (cur?.misses ?? 0) + pending.misses,
      invalidations: (cur?.invalidations ?? 0) + pending.invalidations,
    };
    try {
      await store.commit({
        writes: [
          {
            kind: 'put',
            collection: CACHE_COLLECTION,
            id: stats.docId,
            data: next as unknown as Record<string, unknown>,
            expectedVersion: existing?.version ?? 0,
          },
        ],
      });
      return;
    } catch (err) {
      if (!isCasConflict(err)) throw err;
      if (attempt === 4) return;
    }
  }
};

/** The cache's counters: every stats document of the tenant (one per kit instance), flushed first. */
export const readStats = async (
  rt: RetrievalRuntime,
  ctx: RuntimeContext
): Promise<Pick<CacheStatsDoc, 'hits' | 'misses' | 'invalidations'>> => {
  await bumpStats(rt, ctx, {}, { flush: true });
  const docs = await rt.handles.storeFor(ctx).query<CacheStatsDoc>(CACHE_COLLECTION, {
    index: 'by_kind',
    values: [ctx.tenantId, 'cache_stats'],
  });
  const sum = { hits: 0, misses: 0, invalidations: 0 };
  for (const d of docs) {
    sum.hits += d.data.hits;
    sum.misses += d.data.misses;
    sum.invalidations += d.data.invalidations;
  }
  return sum;
};

/** The markers of the tenant's cached results: one small document per entry. */
const listMarkers = (rt: RetrievalRuntime, ctx: RuntimeContext): Promise<readonly StoredDoc<CacheMarkerDoc>[]> =>
  rt.handles.storeFor(ctx).query<CacheMarkerDoc>(CACHE_COLLECTION, {
    index: 'by_kind',
    values: [ctx.tenantId, 'cache_marker'],
  });

/** How many results the tenant has cached in the current generation. */
export const countEntries = async (rt: RetrievalRuntime, ctx: RuntimeContext): Promise<number> => {
  const generation = await currentGeneration(rt, ctx);
  return (await listMarkers(rt, ctx)).filter((m) => m.data.generation === generation).length;
};

/** Every document of one cached result: its entry, marker and dependencies. */
const docsOfKey = (rt: RetrievalRuntime, ctx: RuntimeContext, cacheKey: string): Promise<readonly StoredDoc<CacheDoc>[]> =>
  rt.handles.storeFor(ctx).query<CacheDoc>(CACHE_COLLECTION, { index: 'by_key', values: [cacheKey] });

const deleteOps = (docs: readonly StoredDoc<CacheDoc>[]): WriteOp[] =>
  docs.map((d) => ({ kind: 'delete', collection: CACHE_COLLECTION, id: d.id, expectedVersion: d.version }));

const MAX_INVALIDATION_CAS_ATTEMPTS = 8;

export const deleteCacheKeys = async (
  rt: RetrievalRuntime,
  ctx: RuntimeContext,
  cacheKeys: ReadonlySet<string>
): Promise<number> => {
  if (cacheKeys.size === 0) return 0;
  const seed = `${ctx.runId ?? ctx.taskId ?? ctx.traceId}:cache-invalidate:${cacheKeys.size}`;
  const { writesCount, entriesRemoved } = await withCasRetry(
    { attempts: MAX_INVALIDATION_CAS_ATTEMPTS, seed },
    async () => {
      const writes: WriteOp[] = [];
      let removed = 0;
      for (const cacheKey of cacheKeys) {
        const docs = await docsOfKey(rt, ctx, cacheKey);
        removed += docs.filter((d) => d.data.recordKind === 'cache_entry').length;
        writes.push(...deleteOps(docs));
      }
      if (writes.length > 0) {
        await rt.handles.storeFor(ctx).commit({ writes });
      }
      return { writesCount: writes.length, entriesRemoved: removed };
    }
  );
  if (writesCount > 0) {
    await bumpStats(rt, ctx, { invalidations: entriesRemoved > 0 ? entriesRemoved : 1 });
  }
  return entriesRemoved;
};

/**
 * Invalidates cached results: those depending on `filter`'s source, actor or scope, or, with no
 * filter, all of them. Every invalidation first advances the write fence (see `CACHE_WRITE_FENCE`).
 * Retiring all of them advances the generation instead of deleting each one; their documents go
 * as the oldest when the cache is full. `count` reads how many current entries that retired.
 */
export const invalidateKeysByFilter = async (
  rt: RetrievalRuntime,
  ctx: RuntimeContext,
  filter?: { readonly sourceId?: string; readonly actorId?: string; readonly scopeId?: string },
  opts: { readonly count?: boolean } = {}
): Promise<number> => {
  const store = rt.handles.storeFor(ctx);
  // First, even when nothing is cached yet: a search still running may have read what this
  // invalidation is about, and must not cache it once this has run.
  await store.acquireFence(CACHE_WRITE_FENCE);

  if (!filter || (!filter.sourceId && !filter.actorId && !filter.scopeId)) {
    const retired = opts.count === true ? await countEntries(rt, ctx) : 0;
    await store.acquireFence(CACHE_GENERATION_FENCE);
    await bumpStats(rt, ctx, { invalidations: retired > 0 ? retired : 1 });
    return retired;
  }

  const cacheKeys = new Set<string>();
  const collectIndex = async (indexName: string, val: string): Promise<void> => {
    const docs = await store.query<CacheDoc>(CACHE_COLLECTION, { index: indexName, values: [val] });
    for (const d of docs) {
      if (d.data.recordKind !== 'cache_entry' && d.data.recordKind !== 'cache_dep') continue;
      cacheKeys.add(d.data.cacheKey);
    }
  };
  if (filter.sourceId) await collectIndex('by_source', filter.sourceId);
  if (filter.actorId) await collectIndex('by_actor', filter.actorId);
  if (filter.scopeId) await collectIndex('by_scope', filter.scopeId);
  return deleteCacheKeys(rt, ctx, cacheKeys);
};

/** What a search caches, and the fence epoch and generation it read before reading any hit. */
export interface CacheWrite {
  readonly cacheKey: string;
  readonly query: string;
  readonly hits: readonly RetrievalHit[];
  readonly generation: number;
  readonly writeEpoch: number;
  readonly sourceIds: readonly string[];
  readonly activeScopeIds: readonly string[];
}

/**
 * Caches one search result, reading only that result's own documents and the tenant's entry
 * markers (to evict the oldest beyond `maxCacheEntries`, older generations first). A lost race,
 * or an invalidation since the search read its hits, leaves the result uncached.
 */
export const writeCacheEntry = async (rt: RetrievalRuntime, ctx: RuntimeContext, w: CacheWrite): Promise<void> => {
  const store = rt.handles.storeFor(ctx);
  const own = await docsOfKey(rt, ctx, w.cacheKey);
  const writes: WriteOp[] = deleteOps(own.filter((d) => d.data.recordKind === 'cache_dep'));
  const existingEntry = own.find((d) => d.id === w.cacheKey && d.data.recordKind === 'cache_entry');
  const existingMarker = own.find((d) => d.id === markerDocId(w.cacheKey));

  // Make room for this entry: evict the oldest others (and their documents).
  const others = [...(await listMarkers(rt, ctx))]
    .filter((m) => m.data.cacheKey !== w.cacheKey)
    .sort((a, b) => compareCacheMarkers(a.data, b.data) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const evicted = others.slice(0, Math.max(0, others.length - (rt.maxCacheEntries - 1)));
  for (const m of evicted) writes.push(...deleteOps(await docsOfKey(rt, ctx, m.data.cacheKey)));

  const createdAt = ctx.nowIso();
  const entryDoc: CacheEntryDoc = {
    recordKind: 'cache_entry',
    tenantId: ctx.tenantId,
    cacheKey: w.cacheKey,
    query: w.query,
    ...(ctx.actorId !== undefined ? { actorId: ctx.actorId } : {}),
    hits: w.hits,
    createdAt,
    generation: w.generation,
  };
  const marker: CacheMarkerDoc = {
    recordKind: 'cache_marker',
    tenantId: ctx.tenantId,
    cacheKey: w.cacheKey,
    createdAt,
    generation: w.generation,
  };
  writes.push(
    {
      kind: 'put',
      collection: CACHE_COLLECTION,
      id: w.cacheKey,
      data: entryDoc as unknown as Record<string, unknown>,
      expectedVersion: existingEntry?.version ?? 0,
    },
    {
      kind: 'put',
      collection: CACHE_COLLECTION,
      id: markerDocId(w.cacheKey),
      data: marker as unknown as Record<string, unknown>,
      expectedVersion: existingMarker?.version ?? 0,
    }
  );

  const sourceIdsToTrack = new Set<string>(w.sourceIds);
  const scopeIdsToTrack = new Set<string>(w.activeScopeIds);
  for (const h of w.hits) {
    sourceIdsToTrack.add(h.id);
    if (h.sourceId) sourceIdsToTrack.add(h.sourceId);
    for (const s of h.allowedScopes ?? []) scopeIdsToTrack.add(s);
  }
  const deps: CacheDepDoc[] = [
    ...(ctx.actorId ? [{ recordKind: 'cache_dep' as const, tenantId: ctx.tenantId, cacheKey: w.cacheKey, actorId: ctx.actorId }] : []),
    ...[...sourceIdsToTrack].map((sourceId) => ({
      recordKind: 'cache_dep' as const,
      tenantId: ctx.tenantId,
      cacheKey: w.cacheKey,
      sourceId,
    })),
    ...[...scopeIdsToTrack].map((scopeId) => ({
      recordKind: 'cache_dep' as const,
      tenantId: ctx.tenantId,
      cacheKey: w.cacheKey,
      scopeId,
    })),
  ];
  deps.forEach((dep, i) =>
    writes.push({
      kind: 'put',
      collection: CACHE_COLLECTION,
      id: `${w.cacheKey}:dep:${i}`,
      data: dep as unknown as Record<string, unknown>,
    })
  );

  try {
    await store.commit({ writes, fence: { scope: CACHE_WRITE_FENCE, epoch: w.writeEpoch } });
  } catch (err) {
    // review #75: another search wrote or evicted these cache documents first. Or an
    // invalidation ran while this search read its hits, which may be stale now. The cache is
    // best-effort; this search's hits stand, and a later search caches afresh.
    if (!isCasConflict(err) && !isFenceStale(err)) throw err;
  }
};
