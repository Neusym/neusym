import {
  cosineSimilarity,
  EMBEDDING_CONTRACT,
  EMBEDDING_PORT,
  normalizeVector,
  type EmbeddingEngine,
} from '@nsym/contract-embedding';
import {
  INDEX_CONTRACT,
  INDEX_PORT,
  isDocumentVisibleToScope,
  resolveIndexScopeFilter,
  type IndexDocument,
  type IndexKitPort,
  type IndexScopeFilter,
} from '@nsym/contract-index';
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
import { RETRIEVAL_POINTS, type RetrievalSearchInput } from '@nsym/contract-retrieval';
import { SCOPES_CONTRACT, SCOPES_PORT, type ScopesPort } from '@nsym/contract-scopes';
import { TOOLS_CONTRACT, TOOLS_PORT, type ToolsPort } from '@nsym/contract-tools';
import {
  compareText,
  sha256Hex,
  type ContextItem,
  type KitDefinition,
  type KitManifest,
  type RuntimeContext,
  type WriteOp,
} from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const SEARCH_VECTOR_KIT: KitManifest = kitJson as KitManifest;

const COLLECTION = 'vector_embeddings' as const;
const DEFAULT_LIMIT = 20;

interface VectorEmbeddingDoc {
  readonly id: string;
  readonly tenantId: string;
  readonly kind: string;
  readonly sourceId?: string;
  readonly title?: string;
  readonly text: string;
  readonly allowedScopes?: readonly string[];
  readonly requiredScopeSets?: readonly (readonly string[])[];
  readonly allowedActors?: readonly string[];
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly vector: readonly number[];
  readonly dimensions: number;
  readonly modelId: string;
  readonly textHash: string;
  readonly updatedAt: string;
}

function embeddingInputFor(doc: Pick<IndexDocument, 'title' | 'text'>): string {
  return doc.title && doc.title.trim().length > 0 ? `${doc.title.trim()}\n${doc.text}` : doc.text;
}

export const searchVectorKit: KitDefinition = {
  manifest: SEARCH_VECTOR_KIT,
  contracts: {
    ports: [EMBEDDING_CONTRACT, INDEX_CONTRACT, SCOPES_CONTRACT, TOOLS_CONTRACT],
    points: [...RETRIEVAL_POINTS],
    events: [...INGESTION_EVENTS, ...LINEAGE_EVENTS, ...MEMORY_EVENTS],
  },
  create(handles, config) {
    const minSimilarity = (config.minSimilarity as number | undefined) ?? 0.15;
    const maxScanDocs = (config.maxScanDocs as number | undefined) ?? 5000;
    const configuredModel = config.model as string | undefined;

    const resolveScope = (
      ctx: RuntimeContext,
      callerScopes?: readonly string[]
    ): Promise<IndexScopeFilter | undefined> =>
      resolveIndexScopeFilter(handles.requirePort<ScopesPort>(SCOPES_PORT), ctx, callerScopes);

    const deleteBySource = async (ctx: RuntimeContext, sourceId: string): Promise<number> => {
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

    const deleteByIds = async (ctx: RuntimeContext, ids: readonly string[]): Promise<number> => {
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

    const indexDocuments = async (ctx: RuntimeContext, docs: readonly IndexDocument[]): Promise<number> => {
      if (docs.length === 0) return 0;
      const embedding = handles.requirePort<EmbeddingEngine>(EMBEDDING_PORT);
      const store = handles.storeFor(ctx);

      const toEmbed: Array<{
        readonly doc: IndexDocument;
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
        await store.commit({ writes });
      }
      return writes.length;
    };

    const syncFromIndexByIds = async (
      ctx: RuntimeContext,
      ids: readonly string[],
      scopeFilter?: IndexScopeFilter
    ): Promise<number> => {
      if (ids.length === 0) return 0;
      const index = handles.requirePort<IndexKitPort>(INDEX_PORT);
      const loaded: IndexDocument[] = [];
      for (const id of new Set(ids)) {
        const doc = await index.get(ctx, ctx.tenantId, id);
        if (!doc) continue;
        if (scopeFilter !== undefined && !isDocumentVisibleToScope(doc, scopeFilter)) continue;
        loaded.push(doc);
      }
      return indexDocuments(ctx, loaded);
    };

    const executeVectorSearch = async (
      ctx: RuntimeContext,
      options: {
        readonly query: string;
        readonly limit?: number;
        readonly kinds?: readonly string[];
        readonly sourceIds?: readonly string[];
        readonly callerScopes?: readonly string[];
      }
    ): Promise<readonly ContextItem[]> => {
      const query = options.query.trim();
      const limit = options.limit ?? DEFAULT_LIMIT;
      if (query.length === 0 || limit <= 0) return [];

      const scopeFilter = await resolveScope(ctx, options.callerScopes);
      if (scopeFilter?.revoked) return [];

      const store = handles.storeFor(ctx);
      const rawDocs =
        options.sourceIds?.length === 1
          ? await store.query<VectorEmbeddingDoc>(COLLECTION, {
              index: 'by_source',
              values: [options.sourceIds[0]!],
              limit: maxScanDocs,
            })
          : await store.query<VectorEmbeddingDoc>(COLLECTION, {
              index: 'by_tenant',
              values: [ctx.tenantId],
              limit: maxScanDocs,
            });

      // Z11-Z12 fail-closed permission filtering BEFORE embedding/scoring so hidden documents
      // never enter vector ranking or leak existence via side channels.
      const visible: VectorEmbeddingDoc[] = [];
      for (const entry of rawDocs) {
        const doc = entry.data;
        if (doc.tenantId !== ctx.tenantId) continue;
        if (doc.metadata?.status === 'invalidated') continue;
        if (options.kinds && options.kinds.length > 0 && !options.kinds.includes(doc.kind)) continue;
        if (options.sourceIds && options.sourceIds.length > 0) {
          if (!doc.sourceId || !options.sourceIds.includes(doc.sourceId)) continue;
        }
        if (!isDocumentVisibleToScope(doc, scopeFilter)) continue;
        visible.push(doc);
      }

      if (visible.length === 0) return [];

      const embedding = handles.requirePort<EmbeddingEngine>(EMBEDDING_PORT);
      const queryResp = await embedding.embed(
        {
          texts: [query],
          ...(configuredModel !== undefined ? { model: configuredModel } : {}),
        },
        ctx
      );
      const rawQueryVec = queryResp.vectors[0];
      if (!rawQueryVec || rawQueryVec.length === 0) return [];
      const queryVec = normalizeVector(rawQueryVec);

      const scored: Array<{ readonly doc: VectorEmbeddingDoc; readonly score: number }> = [];
      for (const doc of visible) {
        if (doc.dimensions !== queryVec.length) continue;
        const sim = cosineSimilarity(queryVec, doc.vector);
        if (sim < minSimilarity) continue;
        scored.push({ doc, score: sim });
      }

      scored.sort((a, b) => b.score - a.score || compareText(a.doc.id, b.doc.id));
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

    return {
      collectors: {
        'vector-search': async (
          ctx: RuntimeContext,
          input: RetrievalSearchInput
        ): Promise<readonly ContextItem[]> =>
          executeVectorSearch(ctx, {
            query: input?.query ?? '',
            limit: input?.limit,
            kinds: input?.kinds,
            sourceIds: input?.sourceIds,
          }),
      },

      events: {
        [EVENT_SOURCE_CHANGED]: async (event, ctx) => {
          const payload = event.payload as SourceChangedPayload | undefined;
          if (!payload?.sourceId) return;
          await deleteBySource(ctx, payload.sourceId);
          if (payload.action === 'deleted') return;
          if (Array.isArray(payload.chunkIds) && payload.chunkIds.length > 0) {
            await syncFromIndexByIds(ctx, payload.chunkIds);
          }
        },

        [EVENT_DERIVED_INVALIDATED]: async (event, ctx) => {
          const payload = event.payload as DerivedInvalidatedPayload | undefined;
          if (!payload) return;
          if (payload.sourceId) {
            await deleteBySource(ctx, payload.sourceId);
          }
          if (Array.isArray(payload.derivedIds) && payload.derivedIds.length > 0) {
            const toDelete = payload.derivedIds.flatMap((id) => [id, memoryIndexDocId(id)]);
            await deleteByIds(ctx, toDelete);
          }
        },

        [EVENT_MEMORY_CHANGED]: async (event, ctx) => {
          const payload = event.payload as MemoryChangedPayload | undefined;
          if (!payload?.claimId) return;
          const docId = memoryIndexDocId(payload.claimId);
          if (payload.action === 'invalidated') {
            await deleteByIds(ctx, [docId]);
            return;
          }
          await syncFromIndexByIds(ctx, [docId]);
        },
      },

      start() {
        const tools = handles.getPort<ToolsPort>(TOOLS_PORT);
        if (!tools) return;

        if (!tools.getTool('search_vector.query')) {
          tools.registerTool({
            name: 'search_vector.query',
            description:
              'Run semantic cosine-similarity vector search over indexed documents with Z11-Z12 scope enforcement.',
            effect: 'read',
            inputSchema: {
              type: 'object',
              required: ['query'],
              additionalProperties: false,
              properties: {
                query: { type: 'string', minLength: 1 },
                limit: { type: 'integer', minimum: 1 },
                kinds: { type: 'array' },
                sourceIds: { type: 'array' },
                callerScopes: { type: 'array' },
              },
            },
            async execute(args, env) {
              const hits = await executeVectorSearch(env.ctx, {
                query: args.query as string,
                ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
                ...(Array.isArray(args.kinds) ? { kinds: args.kinds as readonly string[] } : {}),
                ...(Array.isArray(args.sourceIds) ? { sourceIds: args.sourceIds as readonly string[] } : {}),
                ...(Array.isArray(args.callerScopes)
                  ? { callerScopes: args.callerScopes as readonly string[] }
                  : {}),
              });
              return { untrusted: false, data: { hits } };
            },
          });
        }

        if (!tools.getTool('search_vector.sync')) {
          tools.registerTool({
            name: 'search_vector.sync',
            description: 'Embed and synchronize visible index@1 document ids into vector_embeddings.',
            effect: 'draft',
            inputSchema: {
              type: 'object',
              required: ['docIds'],
              additionalProperties: false,
              properties: {
                docIds: { type: 'array' },
              },
            },
            async execute(args, env) {
              const scopeFilter = await resolveScope(env.ctx);
              if (scopeFilter?.revoked) return { untrusted: false, data: { indexed: 0 } };
              const indexed = await syncFromIndexByIds(
                env.ctx,
                args.docIds as readonly string[],
                scopeFilter
              );
              return { untrusted: false, data: { indexed } };
            },
          });
        }
      },
    };
  },
};

export function createSearchVectorKit(): KitDefinition {
  return searchVectorKit;
}

export default searchVectorKit;
