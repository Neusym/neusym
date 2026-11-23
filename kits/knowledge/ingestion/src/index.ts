import { INDEX_CONTRACT, INDEX_PORT, type IndexDocument, type IndexEngine } from '@nsym/contract-index';
import {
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
} from '@nsym/contract-ingestion';
import { SCOPES_CONTRACT, SCOPES_PORT, type ScopesPort } from '@nsym/contract-scopes';
import {
  sha256Hex,
  stableJson,
  type KitDefinition,
  type KitManifest,
  type RuntimeContext,
  type WriteOp,
} from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const INGESTION_KIT: KitManifest = kitJson as KitManifest;

const DOCS_COLLECTION = 'source_docs' as const;
const CHUNKS_COLLECTION = 'source_chunks' as const;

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
    ports: [INGESTION_CONTRACT, SCOPES_CONTRACT, INDEX_CONTRACT],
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
        await assertActorNotRevoked(ctx);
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
        const index = handles.requirePort<IndexEngine>(INDEX_PORT);
        const existingMatches = await store.query<SourceDocRecord>(DOCS_COLLECTION, {
          index: 'by_external_id',
          values: [externalId],
        });
        const existingStored = existingMatches[0];
        const existingDoc = existingStored?.data;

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

        if (existingDoc && existingDoc.status === 'active' && existingDoc.contentHash === contentHash) {
          const existingChunks = await loadChunks(ctx, existingDoc.id);
          return { doc: existingDoc, chunks: existingChunks, changed: false };
        }

        const now = ctx.nowIso();
        const sourceId = existingDoc ? existingDoc.id : handles.ids.next('src');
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

        await index.deleteBySource(ctx.tenantId, sourceId);
        if (chunks.length > 0) {
          const indexDocs: IndexDocument[] = chunks.map((ch) => ({
            id: ch.id,
            tenantId: ctx.tenantId,
            kind: 'chunk',
            sourceId,
            ...(input.title !== undefined ? { title: input.title } : {}),
            text: ch.text,
            ...(ch.allowedScopes !== undefined ? { allowedScopes: ch.allowedScopes } : {}),
            ...(ch.allowedActors !== undefined ? { allowedActors: ch.allowedActors } : {}),
            metadata: {
              externalId,
              version,
              chunkIndex: ch.chunkIndex,
              ...(ch.metadata ?? {}),
            },
            updatedAt: now,
          }));
          await index.upsert(indexDocs);
        }

        return { doc, chunks, changed: true };
      },

      async deleteSource(ctx: RuntimeContext, sourceId: string): Promise<DeleteSourceResult> {
        await assertActorNotRevoked(ctx);
        const store = handles.storeFor(ctx);
        const index = handles.requirePort<IndexEngine>(INDEX_PORT);
        const existingStored = await store.get<SourceDocRecord>(DOCS_COLLECTION, sourceId);
        if (!existingStored || existingStored.data.status === 'deleted') {
          await index.deleteBySource(ctx.tenantId, sourceId);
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

        await index.deleteBySource(ctx.tenantId, sourceId);
        return { deleted: true, sourceId, removedChunks: oldChunks.length };
      },

      async getSource(ctx: RuntimeContext, sourceId: string): Promise<SourceDocRecord | undefined> {
        await assertActorNotRevoked(ctx);
        const doc = await handles.storeFor(ctx).get<SourceDocRecord>(DOCS_COLLECTION, sourceId);
        return doc?.data;
      },

      async getSourceByExternalId(
        ctx: RuntimeContext,
        externalId: string
      ): Promise<SourceDocRecord | undefined> {
        await assertActorNotRevoked(ctx);
        const docs = await handles.storeFor(ctx).query<SourceDocRecord>(DOCS_COLLECTION, {
          index: 'by_external_id',
          values: [externalId],
        });
        return docs[0]?.data;
      },

      async listSources(
        ctx: RuntimeContext,
        options?: { readonly includeDeleted?: boolean }
      ): Promise<readonly SourceDocRecord[]> {
        await assertActorNotRevoked(ctx);
        const all = await handles.storeFor(ctx).query<SourceDocRecord>(
          DOCS_COLLECTION,
          options?.includeDeleted === true
            ? { index: 'by_tenant', values: [ctx.tenantId] }
            : { index: 'by_status', values: ['active'] }
        );
        return all
          .map((d) => d.data)
          .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      },

      async listChunks(ctx: RuntimeContext, sourceId: string): Promise<readonly SourceChunkRecord[]> {
        await assertActorNotRevoked(ctx);
        return loadChunks(ctx, sourceId);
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
