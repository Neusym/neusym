import { cosineSimilarity, EMBEDDING_PORT, normalizeVector, type EmbeddingDriver } from '@neusym/contract-embedding';
import { isDocumentVisibleToScope } from '@neusym/contract-search-index';
import { compareText, type ContextItem, type RuntimeContext } from '@neusym/sdk';
import { COLLECTION, DEFAULT_LIMIT, SEARCH_VECTOR_KIT } from './constants.js';
import { resolveScope } from './indexing.js';
import type { SearchVectorRuntime, VectorEmbeddingDoc } from './types.js';

export const executeVectorSearch = async (
  rt: SearchVectorRuntime,
  ctx: RuntimeContext,
  options: {
    readonly query: string;
    readonly limit?: number;
    readonly kinds?: readonly string[];
    readonly sourceIds?: readonly string[];
    readonly callerScopes?: readonly string[];
  }
): Promise<readonly ContextItem[]> => {
  const { handles, minSimilarity, maxScanDocs, configuredModel } = rt;
  const query = options.query.trim();
  const limit = options.limit ?? DEFAULT_LIMIT;
  if (query.length === 0 || limit <= 0) return [];

  const scopeFilter = await resolveScope(rt, ctx, options.callerScopes);
  if (scopeFilter?.revoked) return [];

  const store = handles.storeFor(ctx);
  const filter =
    options.sourceIds?.length === 1
      ? { index: 'by_source', values: [options.sourceIds[0]!] }
      : { index: 'by_tenant', values: [ctx.tenantId] };
  const embedding = handles.requirePort<EmbeddingDriver>(EMBEDDING_PORT);
  let queryVec: number[] | undefined;
  const scored: Array<{ readonly doc: VectorEmbeddingDoc; readonly score: number }> = [];
  const byRank = (a: { doc: VectorEmbeddingDoc; score: number }, b: { doc: VectorEmbeddingDoc; score: number }) =>
    b.score - a.score || compareText(a.doc.id, b.doc.id);

  // Every stored embedding is scored, read `maxScanDocs` at a time in id order: a fixed cap left
  // every document past it unmatchable, silently. Only the best `limit` so far are kept between pages.
  let afterId: string | undefined;
  for (;;) {
    const page = await store.query<VectorEmbeddingDoc>(COLLECTION, {
      ...filter,
      order: 'asc',
      limit: maxScanDocs,
      ...(afterId !== undefined ? { afterId } : {}),
    });
    for (const entry of page) {
      const doc = entry.data;
      // Z11-Z12 fail-closed permission filtering BEFORE embedding/scoring so hidden documents
      // never enter vector ranking or leak existence via side channels.
      if (doc.tenantId !== ctx.tenantId) continue;
      if (doc.metadata?.status === 'invalidated') continue;
      if (options.kinds && options.kinds.length > 0 && !options.kinds.includes(doc.kind)) continue;
      if (options.sourceIds && options.sourceIds.length > 0) {
        if (!doc.sourceId || !options.sourceIds.includes(doc.sourceId)) continue;
      }
      if (!isDocumentVisibleToScope(doc, scopeFilter)) continue;
      // The query is embedded once, and only when some document is visible.
      if (queryVec === undefined) {
        const queryResp = await embedding.embed(
          {
            texts: [query],
            ...(configuredModel !== undefined ? { model: configuredModel } : {}),
          },
          ctx
        );
        const rawQueryVec = queryResp.vectors[0];
        if (!rawQueryVec || rawQueryVec.length === 0) return [];
        queryVec = normalizeVector(rawQueryVec);
      }
      if (doc.dimensions !== queryVec.length) continue;
      const sim = cosineSimilarity(queryVec, doc.vector);
      if (sim < minSimilarity) continue;
      scored.push({ doc, score: sim });
    }
    if (scored.length > limit) {
      scored.sort(byRank);
      scored.length = limit;
    }
    if (page.length < maxScanDocs) break;
    afterId = page[page.length - 1]!.id;
  }

  scored.sort(byRank);
  return scored.slice(0, limit).map(
    ({ doc, score }): ContextItem => ({
      id: doc.id,
      source: 'retrieval:vector',
      tenantId: doc.tenantId,
      kind: doc.kind,
      content: doc.text,
      tainted: true,
      meta: {
        score,
        similarity: score,
        embeddingModel: doc.modelId,
        ...(doc.sourceId !== undefined ? { sourceId: doc.sourceId } : {}),
        ...(doc.title !== undefined ? { title: doc.title } : {}),
        ...(doc.allowedScopes !== undefined ? { allowedScopes: doc.allowedScopes } : {}),
        ...(doc.requiredScopeSets !== undefined ? { requiredScopeSets: doc.requiredScopeSets } : {}),
        ...(doc.allowedActors !== undefined ? { allowedActors: doc.allowedActors } : {}),
        ...(doc.metadata !== undefined ? { metadata: doc.metadata } : {}),
        retriever: SEARCH_VECTOR_KIT.id,
      },
    })
  );
};
