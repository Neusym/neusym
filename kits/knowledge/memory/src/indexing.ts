import { SEARCH_INDEX_PORT, type SearchIndexDocument, type SearchIndexKitPort, type SearchIndexScopeFilter } from '@neusym/contract-search-index';
import { EVENT_MEMORY_CHANGED, type MemoryChangedPayload, type MemoryClaimRecord } from '@neusym/contract-memory';
import { SCOPES_PORT, type ScopesPort } from '@neusym/contract-scopes';
import type { RuntimeContext, StoredDoc, WriteOp } from '@neusym/sdk';
import { CLAIMS_COLLECTION, INDEX_KIND_MEMORY_CLAIM, MEMORY_KIT } from './constants.js';
import { indexDocId, renderClaimText } from './helpers.js';
import type { MemoryRuntime } from './types.js';

export const resolveScope = async (rt: MemoryRuntime, ctx: RuntimeContext): Promise<SearchIndexScopeFilter | undefined> => {
  const { handles } = rt;
  if (!ctx.actorId) return undefined;
  const scopes = handles.requirePort<ScopesPort>(SCOPES_PORT);
  const actorScopes = await scopes.listActorScopes(ctx, ctx.actorId);
  const activeScopeIds = actorScopes.filter((s) => !s.revoked).map((s) => s.id);
  if (actorScopes.length > 0 && activeScopeIds.length === 0) {
    return { actorId: ctx.actorId, activeScopeIds: [], revoked: true };
  }
  return { actorId: ctx.actorId, activeScopeIds, revoked: false };
};

export const upsertInIndex = async (rt: MemoryRuntime, ctx: RuntimeContext, claim: MemoryClaimRecord): Promise<void> => {
  const { handles } = rt;
  const index = handles.requirePort<SearchIndexKitPort>(SEARCH_INDEX_PORT);
  if (claim.status === 'invalidated') {
    await index.delete(ctx, claim.tenantId, [indexDocId(claim.id)]);
    return;
  }
  const doc: SearchIndexDocument = {
    id: indexDocId(claim.id),
    tenantId: claim.tenantId,
    kind: INDEX_KIND_MEMORY_CLAIM,
    ...(claim.sourceId !== undefined ? { sourceId: claim.sourceId } : {}),
    title: claim.title ?? `${claim.kind}:${claim.id}`,
    text: renderClaimText(claim),
    ...(claim.allowedScopes !== undefined ? { allowedScopes: claim.allowedScopes } : {}),
    ...(claim.requiredScopeSets !== undefined ? { requiredScopeSets: claim.requiredScopeSets } : {}),
    ...(claim.scope === 'actor' && claim.actorId ? { allowedActors: [claim.actorId] } : {}),
    metadata: {
      claimId: claim.id,
      claimKind: claim.kind,
      claimStatus: claim.status,
      // The generic flag retrievers read to keep unverified memory out of context (review #73).
      candidate: claim.status === 'candidate',
      scope: claim.scope,
    },
    updatedAt: claim.updatedAt,
  };
  await index.upsert(ctx, [doc]);
};

export const invalidateDocs = async (
  rt: MemoryRuntime,
  ctx: RuntimeContext,
  docs: readonly StoredDoc<MemoryClaimRecord>[],
  reason: string
): Promise<void> => {
  const { handles } = rt;
  const active = docs.filter((d) => d.data.status !== 'invalidated');
  if (active.length === 0) return;

  const now = ctx.nowIso();
  const writes: WriteOp[] = active.map((stored) => {
    const updated: MemoryClaimRecord = {
      ...stored.data,
      status: 'invalidated',
      updatedAt: now,
      invalidatedAt: now,
      invalidationReason: reason,
    };
    return {
      kind: 'put',
      collection: CLAIMS_COLLECTION,
      id: stored.id,
      data: updated as unknown as Record<string, unknown>,
      expectedVersion: stored.version,
    };
  });

  const events = active.map((stored) => ({
    type: EVENT_MEMORY_CHANGED,
    source: MEMORY_KIT.id,
    traceId: ctx.traceId,
    payload: {
      claimId: stored.id,
      action: 'invalidated',
      ...(stored.data.sourceId !== undefined ? { sourceId: stored.data.sourceId } : {}),
      kind: stored.data.kind,
    } satisfies MemoryChangedPayload,
  }));

  await handles.storeFor(ctx).commit({ writes, events });
  const index = handles.requirePort<SearchIndexKitPort>(SEARCH_INDEX_PORT);
  await index.delete(
    ctx,
    ctx.tenantId,
    active.map((d) => indexDocId(d.id))
  );
};
