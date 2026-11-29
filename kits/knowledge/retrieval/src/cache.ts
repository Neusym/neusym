import type { RuntimeContext, WriteOp } from '@nsym/sdk';
import { CACHE_COLLECTION, CACHE_WRITE_FENCE, STATS_DOC_ID } from './constants.js';
import { isCasConflict } from './helpers.js';
import type { CacheDepDoc, CacheEntryDoc, CacheStatsDoc, RetrievalRuntime } from './types.js';

export const isExpired = (rt: RetrievalRuntime, ctx: RuntimeContext, entry: CacheEntryDoc): boolean => {
  const { cacheTtlMs } = rt;
  if (cacheTtlMs <= 0) return false;
  const createdMs = Date.parse(entry.createdAt);
  return !Number.isFinite(createdMs) || ctx.nowMs() - createdMs >= cacheTtlMs;
};

export const bumpStats = async (
  rt: RetrievalRuntime,
  ctx: RuntimeContext,
  delta: Partial<Pick<CacheStatsDoc, 'hits' | 'misses' | 'invalidations'>>
): Promise<void> => {
  const { handles } = rt;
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

export const deleteCacheKeys = async (
  rt: RetrievalRuntime,
  ctx: RuntimeContext,
  cacheKeys: ReadonlySet<string>
): Promise<number> => {
  const { handles } = rt;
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
    await bumpStats(rt, ctx, { invalidations: entriesRemoved > 0 ? entriesRemoved : 1 });
  }
  return entriesRemoved;
};

export const invalidateKeysByFilter = async (
  rt: RetrievalRuntime,
  ctx: RuntimeContext,
  filter?: { readonly sourceId?: string; readonly actorId?: string; readonly scopeId?: string }
): Promise<number> => {
  const { handles } = rt;
  const store = handles.storeFor(ctx);
  // First, even when nothing is cached yet: a search still running may have read what this
  // invalidation is about, and must not cache it once this has run.
  await store.acquireFence(CACHE_WRITE_FENCE);
  const cacheKeys = new Set<string>();

  if (!filter || (!filter.sourceId && !filter.actorId && !filter.scopeId)) {
    const all = await store.query<CacheEntryDoc | CacheDepDoc | CacheStatsDoc>(CACHE_COLLECTION, {
      index: 'by_tenant',
      values: [ctx.tenantId],
    });
    for (const d of all) {
      if (d.data.recordKind === 'cache_entry') cacheKeys.add(d.data.cacheKey);
    }
    return deleteCacheKeys(rt, ctx, cacheKeys);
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
  return deleteCacheKeys(rt, ctx, cacheKeys);
};
