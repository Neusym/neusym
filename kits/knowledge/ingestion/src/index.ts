import { SEARCH_INDEX_CONTRACT, SEARCH_INDEX_PORT, type SearchIndexDocument, type SearchIndexKitPort } from '@neusym/contract-search-index';
import {
  CODE_SOURCE_WRITE_DENIED,
  EVENT_SOURCE_CHANGED,
  INGESTION_CONTRACT,
  INGESTION_EVENTS,
  INGESTION_PORT,
  type DeleteSourceResult,
  type IngestSourceInput,
  type IngestSourceResult,
  type IngestionPort,
  type SourceChangedPayload,
  type SourceChunkRecord,
  type SourceDocRecord,
} from '@neusym/contract-ingestion';
import { SCOPES_CONTRACT, SCOPES_PORT, type ScopesPort } from '@neusym/contract-scopes';
import {
  sha256Hex,
  stableJson,
  StoreError,
  type KitDefinition,
  type KitManifest,
  type RuntimeContext,
  type StoredDoc,
  type WriteOp,
} from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const INGESTION_KIT: KitManifest = kitJson as KitManifest;

const DOCS_COLLECTION = 'source_docs' as const;
const CHUNKS_COLLECTION = 'source_chunks' as const;
const MAX_CAS_ATTEMPTS = 5;

/**
 * A new source's id, derived from its externalId, so two first ingests of one externalId write the
 * same document and the store's version check lets only one create it. Sources created before keep
 * their random ids: they are found by externalId.
 */
function sourceIdFor(externalId: string): string {
  return `src_${sha256Hex(externalId).slice(0, 32)}`;
}

function toIndexDocs(
  ctx: RuntimeContext,
  doc: SourceDocRecord,
  chunks: readonly SourceChunkRecord[]
): SearchIndexDocument[] {
  return chunks.map((ch) => ({
    id: ch.id,
    tenantId: ctx.tenantId,
    kind: 'chunk',
    sourceId: doc.id,
    ...(doc.title !== undefined ? { title: doc.title } : {}),
    text: ch.text,
    ...(ch.allowedScopes !== undefined ? { allowedScopes: ch.allowedScopes } : {}),
    ...(ch.allowedActors !== undefined ? { allowedActors: ch.allowedActors } : {}),
    metadata: {
      externalId: doc.externalId,
      version: doc.version,
      chunkIndex: ch.chunkIndex,
      ...(ch.metadata ?? {}),
    },
    updatedAt: doc.updatedAt,
  }));
}

function chunkText(text: string, chunkSize: number, chunkOverlap: number): string[] {
  const normalized = text.trim();
  if (normalized.length === 0) return [];
  const size = Math.max(1, Math.floor(chunkSize));
  const overlap = Math.min(Math.max(0, Math.floor(chunkOverlap)), Math.max(0, size - 1));
  const step = Math.max(1, size - overlap);
  const out: string[] = [];
  for (let start = 0; start < normalized.length; start += step) {
    const slice = normalized.slice(start, start + size);
    if (slice.length > 0) out.push(slice);
    if (start + size >= normalized.length) break;
  }
  return out;
}

export const ingestionKit: KitDefinition = {
  manifest: INGESTION_KIT,
  contracts: {
    ports: [INGESTION_CONTRACT, SCOPES_CONTRACT, SEARCH_INDEX_CONTRACT],
    events: [...INGESTION_EVENTS],
  },
  create(handles, config) {
    const defaultChunkSize = config.defaultChunkSize as number;
    const defaultChunkOverlap = config.defaultChunkOverlap as number;

    const assertActorNotRevoked = async (ctx: RuntimeContext): Promise<void> => {
      if (!ctx.actorId) return;
      const scopes = handles.requirePort<ScopesPort>(SCOPES_PORT);
      const actorScopes = await scopes.listActorScopes(ctx, ctx.actorId);
      if (actorScopes.length > 0 && actorScopes.every((s) => s.revoked)) {
        throw new Error(`ACTOR_SCOPE_REVOKED: Actor "${ctx.actorId}" scopes are revoked.`);
      }
    };

    /**
     * review #80: what the caller may read of a source or chunk, as `search-index@1` filters search: an
     * `allowedActors` list must name the caller, and an `allowedScopes` list must name one of its
     * active scopes. A context with no actor (the host's) reads everything; a revoked actor nothing.
     */
    const readerFor = async (
      ctx: RuntimeContext
    ): Promise<(rec: { readonly allowedScopes?: readonly string[]; readonly allowedActors?: readonly string[] }) => boolean> => {
      await assertActorNotRevoked(ctx);
      const actorId = ctx.actorId;
      if (!actorId) return () => true;
      const actorScopes = await handles.requirePort<ScopesPort>(SCOPES_PORT).listActorScopes(ctx, actorId);
      const active = new Set(actorScopes.filter((s) => !s.revoked).map((s) => s.id));
      return (rec) =>
        (rec.allowedActors === undefined || rec.allowedActors.length === 0 || rec.allowedActors.includes(actorId)) &&
        (rec.allowedScopes === undefined || rec.allowedScopes.length === 0 || rec.allowedScopes.some((s) => active.has(s)));
    };

    /**
     * Replaces a source's chunks in `search-index@1`, then records which content the index holds. When the
     * stored source changed meanwhile (a racing ingest or delete, whose own index writes may have
     * landed before these), it indexes what the store now holds instead, so the last writer to
     * finish leaves the index matching the store.
     */
    const indexChunks = async (
      ctx: RuntimeContext,
      doc: SourceDocRecord,
      chunks: readonly SourceChunkRecord[]
    ): Promise<SourceDocRecord> => {
      const index = handles.requirePort<SearchIndexKitPort>(SEARCH_INDEX_PORT);
      const store = handles.storeFor(ctx);
      let target = doc;
      let targetChunks = chunks;
      let stored: StoredDoc<SourceDocRecord> | undefined;
      for (let attempt = 1; ; attempt++) {
        await index.deleteBySource(ctx, ctx.tenantId, target.id);
        if (targetChunks.length > 0) await index.upsert(ctx, toIndexDocs(ctx, target, targetChunks));
        stored = await store.get<SourceDocRecord>(DOCS_COLLECTION, doc.id);
        if (!stored || stored.data.status !== 'active') {
          // Deleted meanwhile: these writes may have landed after the delete cleared the index.
          await index.deleteBySource(ctx, ctx.tenantId, doc.id);
          return doc;
        }
        if (stored.data.contentHash === target.contentHash) break;
        if (attempt >= MAX_CAS_ATTEMPTS) return doc;
        target = stored.data;
        targetChunks = await loadChunks(ctx, doc.id);
      }
      if (stored.data.contentHash !== doc.contentHash) return doc;
      const marked: SourceDocRecord = { ...stored.data, indexedContentHash: doc.contentHash };
      try {
        await store.commit({
          writes: [
            {
              kind: 'put',
              collection: DOCS_COLLECTION,
              id: doc.id,
              data: marked as unknown as Record<string, unknown>,
              expectedVersion: stored.version,
            },
          ],
        });
      } catch {
        // Unmarked, the next ingest of this content indexes it again: harmless, the upsert is idempotent.
        return doc;
      }
      return marked;
    };

    const loadChunks = async (ctx: RuntimeContext, sourceId: string): Promise<SourceChunkRecord[]> => {
      const store = handles.storeFor(ctx);
      const docs = await store.query<SourceChunkRecord>(CHUNKS_COLLECTION, {
        index: 'by_source',
        values: [sourceId],
      });
      return docs.map((d) => d.data).sort((a, b) => a.chunkIndex - b.chunkIndex);
    };

    const port: IngestionPort = {
      async ingestSource(ctx: RuntimeContext, input: IngestSourceInput): Promise<IngestSourceResult> {
        // Refuses a revoked actor; writes follow the read rule (see below).
        const canRead = await readerFor(ctx);
        const externalId = input.externalId?.trim();
        if (!externalId) {
          throw new Error('IngestSourceInput.externalId must be a non-empty string.');
        }

        const chunkSize = input.chunkSize ?? defaultChunkSize;
        const chunkOverlap = input.chunkOverlap ?? defaultChunkOverlap;
        if (!Number.isInteger(chunkSize) || chunkSize < 1) {
          throw new Error('chunkSize must be a positive integer.');
        }
        if (!Number.isInteger(chunkOverlap) || chunkOverlap < 0 || chunkOverlap >= chunkSize) {
          throw new Error('chunkOverlap must be a non-negative integer smaller than chunkSize.');
        }

        const store = handles.storeFor(ctx);
        const contentHash = sha256Hex(
          stableJson({
            title: input.title ?? null,
            content: input.content,
            chunkSize,
            chunkOverlap,
            allowedScopes: input.allowedScopes ?? null,
            allowedActors: input.allowedActors ?? null,
            metadata: input.metadata ?? null,
          })
        );

        // A racing ingest of the same externalId loses the CAS on the source document (a new source's
        // id derives from its externalId, so both write the same document) and runs again on top of it.
        for (let attempt = 1; ; attempt++) {
          const existingMatches = await store.query<SourceDocRecord>(DOCS_COLLECTION, {
            index: 'by_external_id',
            values: [externalId],
          });
          const existingStored = existingMatches[0];
          const existingDoc = existingStored?.data;
          // Replacing a source would drop the scopes that hide it from this actor, and even a no-op
          // ingest returns the stored record: neither is for an actor who may not read it.
          if (existingDoc && !canRead(existingDoc)) {
            throw Object.assign(
              new Error(`${CODE_SOURCE_WRITE_DENIED}: the source for externalId "${externalId}" is not one this actor may read.`),
              { code: CODE_SOURCE_WRITE_DENIED, retryable: false }
            );
          }

          if (existingDoc && existingDoc.status === 'active' && existingDoc.contentHash === contentHash) {
            const existingChunks = await loadChunks(ctx, existingDoc.id);
            // review #80: saved but never indexed (indexing failed last time): index it now.
            const doc =
              existingDoc.indexedContentHash === contentHash ? existingDoc : await indexChunks(ctx, existingDoc, existingChunks);
            return { doc, chunks: existingChunks, changed: false };
          }

          const now = ctx.nowIso();
          const sourceId = existingDoc ? existingDoc.id : sourceIdFor(externalId);
          const version = existingDoc ? existingDoc.version + 1 : 1;
          const action: SourceChangedPayload['action'] =
            existingDoc && existingDoc.status === 'active' ? 'updated' : 'added';

          const pieces = chunkText(input.content, chunkSize, chunkOverlap);
          const chunks: SourceChunkRecord[] = pieces.map((text, idx) => ({
            id: `${sourceId}:c${idx}`,
            tenantId: ctx.tenantId,
            sourceId,
            chunkIndex: idx,
            text,
            contentHash: sha256Hex(text),
            ...(input.allowedScopes !== undefined ? { allowedScopes: [...input.allowedScopes] } : {}),
            ...(input.allowedActors !== undefined ? { allowedActors: [...input.allowedActors] } : {}),
            ...(input.metadata !== undefined ? { metadata: structuredClone(input.metadata) } : {}),
            updatedAt: now,
          }));

          const doc: SourceDocRecord = {
            id: sourceId,
            tenantId: ctx.tenantId,
            externalId,
            ...(input.title !== undefined ? { title: input.title } : {}),
            content: input.content,
            contentHash,
            version,
            status: 'active',
            chunkCount: chunks.length,
            ...(input.allowedScopes !== undefined ? { allowedScopes: [...input.allowedScopes] } : {}),
            ...(input.allowedActors !== undefined ? { allowedActors: [...input.allowedActors] } : {}),
            ...(input.metadata !== undefined ? { metadata: structuredClone(input.metadata) } : {}),
            createdAt: existingDoc?.createdAt ?? now,
            updatedAt: now,
          };

          const oldChunks = existingDoc
            ? await store.query<SourceChunkRecord>(CHUNKS_COLLECTION, {
                index: 'by_source',
                values: [sourceId],
              })
            : [];

          const writes: WriteOp[] = [
            {
              kind: 'put',
              collection: DOCS_COLLECTION,
              id: sourceId,
              data: doc as unknown as Record<string, unknown>,
              expectedVersion: existingStored?.version ?? 0,
            },
          ];

          for (const old of oldChunks) {
            writes.push({
              kind: 'delete',
              collection: CHUNKS_COLLECTION,
              id: old.id,
              expectedVersion: old.version,
            });
          }
          for (const ch of chunks) {
            writes.push({
              kind: 'put',
              collection: CHUNKS_COLLECTION,
              id: ch.id,
              data: ch as unknown as Record<string, unknown>,
            });
          }

          const payload: SourceChangedPayload = {
            sourceId,
            action,
            version: String(version),
            contentHash,
            chunkIds: chunks.map((c) => c.id),
          };

          try {
            await store.commit({
              writes,
              events: [
                {
                  type: EVENT_SOURCE_CHANGED,
                  source: INGESTION_KIT.id,
                  traceId: ctx.traceId,
                  payload,
                },
              ],
            });
          } catch (err) {
            if (err instanceof StoreError && err.code === 'CAS_CONFLICT' && attempt < MAX_CAS_ATTEMPTS) continue;
            throw err;
          }

          const indexed = await indexChunks(ctx, doc, chunks);
          return { doc: indexed, chunks, changed: true };
        }
      },

      async deleteSource(ctx: RuntimeContext, sourceId: string): Promise<DeleteSourceResult> {
        const canRead = await readerFor(ctx);
        const store = handles.storeFor(ctx);
        const index = handles.requirePort<SearchIndexKitPort>(SEARCH_INDEX_PORT);
        const existingStored = await store.get<SourceDocRecord>(DOCS_COLLECTION, sourceId);
        // A source the actor may not read is not there for them (getSource's rule): leave it, and its
        // index entries, alone.
        if (existingStored && !canRead(existingStored.data)) return { deleted: false, sourceId, removedChunks: 0 };
        if (!existingStored || existingStored.data.status === 'deleted') {
          await index.deleteBySource(ctx, ctx.tenantId, sourceId);
          return { deleted: false, sourceId, removedChunks: 0 };
        }

        const oldChunks = await store.query<SourceChunkRecord>(CHUNKS_COLLECTION, {
          index: 'by_source',
          values: [sourceId],
        });
        const now = ctx.nowIso();
        const nextVersion = existingStored.data.version + 1;
        const deletedDoc: SourceDocRecord = {
          ...existingStored.data,
          status: 'deleted',
          version: nextVersion,
          chunkCount: 0,
          updatedAt: now,
        };

        const writes: WriteOp[] = [
          {
            kind: 'put',
            collection: DOCS_COLLECTION,
            id: sourceId,
            data: deletedDoc as unknown as Record<string, unknown>,
            expectedVersion: existingStored.version,
          },
          ...oldChunks.map(
            (ch): WriteOp => ({
              kind: 'delete',
              collection: CHUNKS_COLLECTION,
              id: ch.id,
              expectedVersion: ch.version,
            })
          ),
        ];

        const payload: SourceChangedPayload = {
          sourceId,
          action: 'deleted',
          version: String(nextVersion),
          chunkIds: oldChunks.map((c) => c.id),
        };

        await store.commit({
          writes,
          events: [
            {
              type: EVENT_SOURCE_CHANGED,
              source: INGESTION_KIT.id,
              traceId: ctx.traceId,
              payload,
            },
          ],
        });

        await index.deleteBySource(ctx, ctx.tenantId, sourceId);
        return { deleted: true, sourceId, removedChunks: oldChunks.length };
      },

      async getSource(ctx: RuntimeContext, sourceId: string): Promise<SourceDocRecord | undefined> {
        const canRead = await readerFor(ctx);
        const doc = await handles.storeFor(ctx).get<SourceDocRecord>(DOCS_COLLECTION, sourceId);
        return doc && canRead(doc.data) ? doc.data : undefined;
      },

      async getSourceByExternalId(
        ctx: RuntimeContext,
        externalId: string
      ): Promise<SourceDocRecord | undefined> {
        const canRead = await readerFor(ctx);
        const docs = await handles.storeFor(ctx).query<SourceDocRecord>(DOCS_COLLECTION, {
          index: 'by_external_id',
          values: [externalId],
        });
        const doc = docs[0]?.data;
        return doc && canRead(doc) ? doc : undefined;
      },

      async listSources(
        ctx: RuntimeContext,
        options?: { readonly includeDeleted?: boolean }
      ): Promise<readonly SourceDocRecord[]> {
        const canRead = await readerFor(ctx);
        const all = await handles.storeFor(ctx).query<SourceDocRecord>(
          DOCS_COLLECTION,
          options?.includeDeleted === true
            ? { index: 'by_tenant', values: [ctx.tenantId] }
            : { index: 'by_status', values: ['active'] }
        );
        return all
          .map((d) => d.data)
          .filter(canRead)
          .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      },

      async listChunks(ctx: RuntimeContext, sourceId: string): Promise<readonly SourceChunkRecord[]> {
        const canRead = await readerFor(ctx);
        return (await loadChunks(ctx, sourceId)).filter(canRead);
      },
    };

    return {
      ports: {
        [INGESTION_PORT]: port,
      },
    };
  },
};

export function createIngestionKit(): KitDefinition {
  return ingestionKit;
}

export default ingestionKit;
