import { EVENT_DERIVED_INVALIDATED, type DerivedInvalidatedPayload } from '@neusym/contract-lineage';
import type { MemoryClaimRecord } from '@neusym/contract-memory';
import { EVENT_SCOPE_REVOKED, type ScopeRevokedPayload } from '@neusym/contract-scopes';
import type { KitInstance, StoredDoc } from '@neusym/sdk';
import { CLAIMS_COLLECTION } from './constants.js';
import { invalidateDocs } from './indexing.js';
import type { MemoryRuntime } from './types.js';

export function createMemoryEvents(rt: MemoryRuntime): NonNullable<KitInstance['events']> {
  const { handles } = rt;
  return {
    [EVENT_DERIVED_INVALIDATED]: async (event, ctx) => {
      const payload = event.payload as DerivedInvalidatedPayload | undefined;
      if (!payload) return;
      const store = handles.storeFor(ctx);
      const toInvalidate = new Map<string, StoredDoc<MemoryClaimRecord>>();

      if (payload.sourceId) {
        const bySource = await store.query<MemoryClaimRecord>(CLAIMS_COLLECTION, {
          index: 'by_source',
          values: [payload.sourceId],
        });
        for (const doc of bySource) {
          toInvalidate.set(doc.id, doc);
        }
      }
      for (const derivedId of payload.derivedIds ?? []) {
        const doc = await store.get<MemoryClaimRecord>(CLAIMS_COLLECTION, derivedId);
        if (doc) toInvalidate.set(doc.id, doc);
      }

      await invalidateDocs(rt, ctx, [...toInvalidate.values()], payload.reason ?? 'derived_invalidated');
    },

    [EVENT_SCOPE_REVOKED]: async (event, ctx) => {
      const payload = event.payload as ScopeRevokedPayload | undefined;
      if (!payload?.scopeId) return;
      const store = handles.storeFor(ctx);
      const allDocs = await store.query<MemoryClaimRecord>(CLAIMS_COLLECTION, {
        index: 'by_tenant',
        values: [ctx.tenantId],
      });

      // A claim no one can read any more once this scope is gone: its only allowed scope, or
      // a required group made up of this scope alone.
      const onlyThisScope = (scopes: readonly string[] | undefined): boolean =>
        scopes !== undefined && scopes.length > 0 && scopes.every((s) => s === payload.scopeId);
      const matching = allDocs.filter(
        (doc) =>
          onlyThisScope(doc.data.allowedScopes) ||
          (doc.data.requiredScopeSets ?? []).some((group) => onlyThisScope(group))
      );
      await invalidateDocs(rt, ctx, matching, `scope_revoked:${payload.scopeId}`);
    },
  };
}
