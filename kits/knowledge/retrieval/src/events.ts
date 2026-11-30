import { EVENT_SOURCE_CHANGED, type SourceChangedPayload } from '@neusym/contract-ingestion';
import { EVENT_DERIVED_INVALIDATED, type DerivedInvalidatedPayload } from '@neusym/contract-lineage';
import { EVENT_MEMORY_CHANGED, memoryIndexDocId, type MemoryChangedPayload } from '@neusym/contract-memory';
import { EVENT_SCOPE_REVOKED, type ScopeRevokedPayload } from '@neusym/contract-scopes';
import type { KitInstance } from '@neusym/sdk';
import { invalidateKeysByFilter } from './cache.js';
import type { RetrievalRuntime } from './types.js';

export function createRetrievalEvents(rt: RetrievalRuntime): NonNullable<KitInstance['events']> {
  return {
    [EVENT_SCOPE_REVOKED]: async (event, ctx) => {
      const payload = event.payload as ScopeRevokedPayload | undefined;
      if (!payload) return;
      await invalidateKeysByFilter(rt, ctx, {
        ...(payload.scopeId ? { scopeId: payload.scopeId } : {}),
        ...(payload.actorId ? { actorId: payload.actorId } : {}),
      });
    },

    [EVENT_SOURCE_CHANGED]: async (event, ctx) => {
      const payload = event.payload as SourceChangedPayload | undefined;
      if (!payload?.sourceId) return;
      // review #75: a new source can match any cached query, including one cached as empty.
      if (payload.action === 'added') {
        await invalidateKeysByFilter(rt, ctx);
        return;
      }
      if (payload.action !== 'updated' && payload.action !== 'deleted') return;
      await invalidateKeysByFilter(rt, ctx, { sourceId: payload.sourceId });
    },

    // review #74: a claim changed through memory@1 directly (invalidated, verified, updated)
    // evicts every result that cached it; a new claim can match any cached query.
    [EVENT_MEMORY_CHANGED]: async (event, ctx) => {
      const payload = event.payload as MemoryChangedPayload | undefined;
      if (!payload?.claimId) return;
      if (payload.action === 'added') {
        await invalidateKeysByFilter(rt, ctx);
        return;
      }
      await invalidateKeysByFilter(rt, ctx, { sourceId: memoryIndexDocId(payload.claimId) });
    },

    [EVENT_DERIVED_INVALIDATED]: async (event, ctx) => {
      const payload = event.payload as DerivedInvalidatedPayload | undefined;
      if (!payload) return;
      if (payload.sourceId) {
        await invalidateKeysByFilter(rt, ctx, { sourceId: payload.sourceId });
      }
      for (const derivedId of payload.derivedIds ?? []) {
        await invalidateKeysByFilter(rt, ctx, { sourceId: derivedId });
        // A derived memory claim is cached under its index document id (review #74).
        await invalidateKeysByFilter(rt, ctx, { sourceId: memoryIndexDocId(derivedId) });
      }
    },
  };
}
