import { EMBEDDING_PORT, normalizeVector, type EmbeddingDriver } from '@neusym/contract-embedding';
import {
  SEARCH_INDEX_PORT,
  isDocumentVisibleToScope,
  resolveSearchIndexScopeFilter,
  type SearchIndexDocument,
  type SearchIndexKitPort,
  type SearchIndexScopeFilter,
} from '@neusym/contract-search-index';
import { SCOPES_PORT, type ScopesPort } from '@neusym/contract-scopes';
import { sha256Hex, type FenceCheck, type RuntimeContext, type WriteOp } from '@neusym/sdk';
import { COLLECTION } from './constants.js';
import { embeddingInputFor } from './helpers.js';
import type { SearchVectorRuntime, VectorEmbeddingDoc } from './types.js';

export const resolveScope = (
  rt: SearchVectorRuntime,
  ctx: RuntimeContext,
  callerScopes?: readonly string[]
): Promise<SearchIndexScopeFilter | undefined> =>
  resolveSearchIndexScopeFilter(rt.handles.requirePort<ScopesPort>(SCOPES_PORT), ctx, callerScopes);

export const deleteBySource = async (rt: SearchVectorRuntime, ctx: RuntimeContext, sourceId: string): Promise<number> => {
  const { handles } = rt;
  const store = handles.storeFor(ctx);
  const existing = await store.query<VectorEmbeddingDoc>(COLLECTION, {
    index: 'by_source',
    values: [sourceId],
  });
  if (existing.length === 0) return 0;
  const writes: WriteOp[] = existing.map((d) => ({
    kind: 'delete',
    collection: COLLECTION,
    id: d.id,
    expectedVersion: d.version,
  }));
  await store.commit({ writes });
  return writes.length;
};

export const deleteByIds = async (rt: SearchVectorRuntime, ctx: RuntimeContext, ids: readonly string[]): Promise<number> => {
  const { handles } = rt;
  if (ids.length === 0) return 0;
  const store = handles.storeFor(ctx);
  const writes: WriteOp[] = [];
  for (const id of new Set(ids)) {
    const existing = await store.get<VectorEmbeddingDoc>(COLLECTION, id);
    if (existing) {
      writes.push({
        kind: 'delete',
        collection: COLLECTION,
        id: existing.id,
        expectedVersion: existing.version,
      });
    }
  }
  if (writes.length > 0) await store.commit({ writes });
  return writes.length;
};

/** With `fence`, the writes are refused (`FENCE_STALE`) once that fence moved past its epoch. */
export const indexDocuments = async (
  rt: SearchVectorRuntime,
  ctx: RuntimeContext,
  docs: readonly SearchIndexDocument[],
  fence?: FenceCheck
): Promise<number> => {
  const { handles, configuredModel } = rt;
  if (docs.length === 0) return 0;
  const embedding = handles.requirePort<EmbeddingDriver>(EMBEDDING_PORT);
  const store = handles.storeFor(ctx);

  const toEmbed: Array<{
    readonly doc: SearchIndexDocument;
    readonly input: string;
    readonly textHash: string;
    readonly existingVersion: number;
  }> = [];
  const metadataOnlyWrites: WriteOp[] = [];

  for (const doc of docs) {
    if (doc.tenantId !== ctx.tenantId) continue;
    if (doc.metadata?.status === 'invalidated') continue;
    const input = embeddingInputFor(doc).trim();
    if (input.length === 0) continue;
    const textHash = sha256Hex(input);
    const existing = await store.get<VectorEmbeddingDoc>(COLLECTION, doc.id);
    if (
      existing &&
      existing.data.textHash === textHash &&
      (configuredModel === undefined || existing.data.modelId === configuredModel)
    ) {
      // Text unchanged: still refresh scope/metadata fields so permission tightening takes effect immediately.
      const refreshed: VectorEmbeddingDoc = {
        ...existing.data,
        kind: doc.kind,
        ...(doc.sourceId !== undefined ? { sourceId: doc.sourceId } : {}),
        ...(doc.title !== undefined ? { title: doc.title } : {}),
        text: doc.text,
        ...(doc.allowedScopes !== undefined ? { allowedScopes: [...doc.allowedScopes] } : {}),
        ...(doc.requiredScopeSets !== undefined
          ? { requiredScopeSets: doc.requiredScopeSets.map((g) => [...g]) }
          : {}),
        ...(doc.allowedActors !== undefined ? { allowedActors: [...doc.allowedActors] } : {}),
        ...(doc.metadata !== undefined ? { metadata: structuredClone(doc.metadata) } : {}),
        updatedAt: doc.updatedAt ?? ctx.nowIso(),
      };
      metadataOnlyWrites.push({
        kind: 'put',
        collection: COLLECTION,
        id: doc.id,
        data: refreshed as unknown as Record<string, unknown>,
        expectedVersion: existing.version,
      });
    } else {
      toEmbed.push({
        doc,
        input,
        textHash,
        existingVersion: existing?.version ?? 0,
      });
    }
  }

  const writes: WriteOp[] = [...metadataOnlyWrites];
  if (toEmbed.length > 0) {
    const embedded = await embedding.embed(
      {
        texts: toEmbed.map((item) => item.input),
        ...(configuredModel !== undefined ? { model: configuredModel } : {}),
      },
      ctx
    );
    const now = ctx.nowIso();
    for (let i = 0; i < toEmbed.length; i++) {
      const item = toEmbed[i]!;
      const rawVec = embedded.vectors[i];
      if (!rawVec || rawVec.length === 0) continue;
      const vector = normalizeVector(rawVec);
      const stored: VectorEmbeddingDoc = {
        id: item.doc.id,
        tenantId: ctx.tenantId,
        kind: item.doc.kind,
        ...(item.doc.sourceId !== undefined ? { sourceId: item.doc.sourceId } : {}),
        ...(item.doc.title !== undefined ? { title: item.doc.title } : {}),
        text: item.doc.text,
        ...(item.doc.allowedScopes !== undefined ? { allowedScopes: [...item.doc.allowedScopes] } : {}),
        ...(item.doc.requiredScopeSets !== undefined
          ? { requiredScopeSets: item.doc.requiredScopeSets.map((g) => [...g]) }
          : {}),
        ...(item.doc.allowedActors !== undefined ? { allowedActors: [...item.doc.allowedActors] } : {}),
        ...(item.doc.metadata !== undefined ? { metadata: structuredClone(item.doc.metadata) } : {}),
        vector,
        dimensions: vector.length,
        modelId: embedded.modelId,
        textHash: item.textHash,
        updatedAt: item.doc.updatedAt ?? now,
      };
      writes.push({
        kind: 'put',
        collection: COLLECTION,
        id: stored.id,
        data: stored as unknown as Record<string, unknown>,
        expectedVersion: item.existingVersion,
      });
    }
  }

  if (writes.length > 0) {
    await store.commit({ writes, ...(fence !== undefined ? { fence } : {}) });
  }
  return writes.length;
};

export const syncFromIndexByIds = async (
  rt: SearchVectorRuntime,
  ctx: RuntimeContext,
  ids: readonly string[],
  scopeFilter?: SearchIndexScopeFilter,
  fence?: FenceCheck
): Promise<number> => {
  const { handles } = rt;
  if (ids.length === 0) return 0;
  const index = handles.requirePort<SearchIndexKitPort>(SEARCH_INDEX_PORT);
  const loaded: SearchIndexDocument[] = [];
  for (const id of new Set(ids)) {
    const doc = await index.get(ctx, ctx.tenantId, id);
    if (!doc) continue;
    if (scopeFilter !== undefined && !isDocumentVisibleToScope(doc, scopeFilter)) continue;
    loaded.push(doc);
  }
  return indexDocuments(rt, ctx, loaded, fence);
};
