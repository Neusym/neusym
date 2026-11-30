import { EVENT_SOURCE_CHANGED, type SourceChangedPayload } from '@neusym/contract-ingestion';
import { EVENT_DERIVED_INVALIDATED, type DerivedInvalidatedPayload } from '@neusym/contract-lineage';
import { EVENT_MEMORY_CHANGED, memoryIndexDocId, type MemoryChangedPayload } from '@neusym/contract-memory';
import type { KitInstance } from '@neusym/sdk';
import { deleteByIds, deleteBySource, syncFromIndexByIds } from './indexing.js';
import type { SearchVectorRuntime } from './types.js';

export function createSearchVectorEvents(rt: SearchVectorRuntime): NonNullable<KitInstance['events']> {
  return {
    [EVENT_SOURCE_CHANGED]: async (event, ctx) => {
      const payload = event.payload as SourceChangedPayload | undefined;
      if (!payload?.sourceId) return;
      await deleteBySource(rt, ctx, payload.sourceId);
      if (payload.action === 'deleted') return;
      if (Array.isArray(payload.chunkIds) && payload.chunkIds.length > 0) {
        await syncFromIndexByIds(rt, ctx, payload.chunkIds);
      }
    },

    [EVENT_DERIVED_INVALIDATED]: async (event, ctx) => {
      const payload = event.payload as DerivedInvalidatedPayload | undefined;
      if (!payload) return;
      // Only what was derived from the source goes. The source's own chunks are kept current by
      // source.changed (deleted and re-embedded there), and lineage publishes this event after every
      // source update: deleting by sourceId here dropped the chunks just re-embedded. Memory claims
      // taken from the source are removed through their own memory.changed `invalidated` events.
      if (Array.isArray(payload.derivedIds) && payload.derivedIds.length > 0) {
        const toDelete = payload.derivedIds.flatMap((id) => [id, memoryIndexDocId(id)]);
        await deleteByIds(rt, ctx, toDelete);
      }
    },

    [EVENT_MEMORY_CHANGED]: async (event, ctx) => {
      const payload = event.payload as MemoryChangedPayload | undefined;
      if (!payload?.claimId) return;
      const docId = memoryIndexDocId(payload.claimId);
      if (payload.action === 'invalidated') {
        await deleteByIds(rt, ctx, [docId]);
        return;
      }
      await syncFromIndexByIds(rt, ctx, [docId]);
    },
  };
}
