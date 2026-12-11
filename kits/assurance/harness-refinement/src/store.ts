import {
  CODE_HARNESS_NOTE_CONTAINS_SECRET,
  EVENT_HARNESS_REFINED,
  EVENT_HARNESS_REVERTED,
  type HarnessLayerKind,
  type HarnessRefinedPayload,
  type HarnessRefinementRecord,
  type HarnessRevertedPayload,
  type ListPromptNotesFilter,
  type ListRefinementsFilter,
  type PromptNoteRecord,
  type RefinementScope,
} from '@neusym/contract-harness-refinement';
import { REDACTOR_PORT, type RedactorPort } from '@neusym/contract-redactor';
import {
  compareText,
  sha256Hex,
  StoreError,
  type EventInput,
  type RuntimeContext,
  type WriteOp,
} from '@neusym/sdk';
import {
  HARNESS_REFINEMENT_KIT,
  MAX_CAS_ATTEMPTS,
  NOTES_COLLECTION,
  REFINEMENTS_COLLECTION,
} from './constants.js';
import type { HarnessRefinementRuntime } from './types.js';

export function codedError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

export function isCasConflict(err: unknown): boolean {
  return (
    (err instanceof StoreError && err.code === 'CAS_CONFLICT') ||
    (typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'CAS_CONFLICT')
  );
}

/** Stable fence scope key for optimistic concurrency between background refinement and rollbacks/edits. */
export function fenceScopeFor(
  scope: RefinementScope,
  sessionId: string | undefined,
  layer: HarnessLayerKind,
  targetKey: string
): string {
  return `ch_fence:${sha256Hex(JSON.stringify([scope, sessionId ?? 'global', layer, targetKey]))}`;
}

export async function advanceTargetFence(
  rt: HarnessRefinementRuntime,
  ctx: RuntimeContext,
  scope: RefinementScope,
  sessionId: string | undefined,
  layer: HarnessLayerKind,
  targetKey: string
): Promise<number> {
  return rt.handles.storeFor(ctx).acquireFence(fenceScopeFor(scope, sessionId, layer, targetKey));
}

export async function getTargetFenceEpoch(
  rt: HarnessRefinementRuntime,
  ctx: RuntimeContext,
  scope: RefinementScope,
  sessionId: string | undefined,
  layer: HarnessLayerKind,
  targetKey: string
): Promise<number> {
  return rt.handles.storeFor(ctx).getFenceEpoch(fenceScopeFor(scope, sessionId, layer, targetKey));
}

export async function assertNoLeakedSecrets(
  rt: HarnessRefinementRuntime,
  ctx: RuntimeContext,
  texts: readonly string[]
): Promise<void> {
  const redactor = rt.handles.getPort<RedactorPort>(REDACTOR_PORT);
  if (!redactor) return;
  await redactor.warmTenant(ctx);
  for (const t of texts) {
    if (redactor.containsSecret(ctx, t)) {
      throw codedError(
        CODE_HARNESS_NOTE_CONTAINS_SECRET,
        'Refinement content contains a secret value and was refused.'
      );
    }
  }
}

export function redactText(rt: HarnessRefinementRuntime, ctx: RuntimeContext, text: string): string {
  const redactor = rt.handles.getPort<RedactorPort>(REDACTOR_PORT);
  return redactor ? redactor.redactText(ctx, text) : text;
}

export function refinedEvent(ctx: RuntimeContext, rec: HarnessRefinementRecord): EventInput {
  const payload: HarnessRefinedPayload = {
    refinementId: rec.id,
    scope: rec.scope,
    ...(rec.sessionId !== undefined ? { sessionId: rec.sessionId } : {}),
    layer: rec.layer,
    targetKey: rec.targetKey,
    status: rec.status,
    triggerKind: rec.triggerKind,
    ...(rec.noteId !== undefined ? { noteId: rec.noteId } : {}),
    ...(rec.proposalId !== undefined ? { proposalId: rec.proposalId } : {}),
    ...(rec.releaseId !== undefined ? { releaseId: rec.releaseId } : {}),
  };
  return {
    type: EVENT_HARNESS_REFINED,
    source: HARNESS_REFINEMENT_KIT.id,
    traceId: ctx.traceId,
    payload,
  };
}

export function revertedEvent(
  ctx: RuntimeContext,
  rec: HarnessRefinementRecord,
  reason: string
): EventInput {
  const payload: HarnessRevertedPayload = {
    refinementId: rec.id,
    scope: rec.scope,
    ...(rec.sessionId !== undefined ? { sessionId: rec.sessionId } : {}),
    layer: rec.layer,
    targetKey: rec.targetKey,
    reason,
    ...(ctx.actorId !== undefined ? { revertedBy: ctx.actorId } : {}),
  };
  return {
    type: EVENT_HARNESS_REVERTED,
    source: HARNESS_REFINEMENT_KIT.id,
    traceId: ctx.traceId,
    payload,
  };
}

export async function listStoredNotes(
  rt: HarnessRefinementRuntime,
  ctx: RuntimeContext,
  filter: ListPromptNotesFilter = {}
): Promise<readonly PromptNoteRecord[]> {
  const store = rt.handles.storeFor(ctx);
  const docs =
    filter.sessionId !== undefined && filter.key !== undefined
      ? await store.query<PromptNoteRecord>(NOTES_COLLECTION, {
          index: 'by_session_key',
          values: [filter.sessionId, filter.key],
        })
      : filter.sessionId !== undefined
        ? await store.query<PromptNoteRecord>(NOTES_COLLECTION, {
            index: 'by_session',
            values: [filter.sessionId],
          })
        : await store.query<PromptNoteRecord>(NOTES_COLLECTION, {
            index: 'by_tenant',
            values: [ctx.tenantId],
          });
  const nowMs = ctx.nowMs();
  const limit =
    filter.limit !== undefined && Number.isInteger(filter.limit) && filter.limit > 0
      ? Math.min(filter.limit, 200)
      : 100;
  return docs
    .map((d) => d.data)
    .filter((n) => {
      if (filter.key !== undefined && n.key !== filter.key) return false;
      if (filter.activeOnly === true && !n.active) return false;
      if (filter.includeExpired !== true && n.expiresAtMs <= nowMs) return false;
      return true;
    })
    .sort((a, b) => compareText(b.updatedAt, a.updatedAt) || b.version - a.version)
    .slice(0, limit);
}

export async function getStoredNote(
  rt: HarnessRefinementRuntime,
  ctx: RuntimeContext,
  noteId: string
): Promise<PromptNoteRecord | undefined> {
  const doc = await rt.handles.storeFor(ctx).get<PromptNoteRecord>(NOTES_COLLECTION, noteId);
  return doc?.data;
}

export async function getStoredRefinement(
  rt: HarnessRefinementRuntime,
  ctx: RuntimeContext,
  refinementId: string
): Promise<HarnessRefinementRecord | undefined> {
  const doc = await rt.handles.storeFor(ctx).get<HarnessRefinementRecord>(REFINEMENTS_COLLECTION, refinementId);
  return doc?.data;
}

export async function listStoredRefinements(
  rt: HarnessRefinementRuntime,
  ctx: RuntimeContext,
  filter: ListRefinementsFilter = {}
): Promise<readonly HarnessRefinementRecord[]> {
  const store = rt.handles.storeFor(ctx);
  const docs =
    filter.sessionId !== undefined
      ? await store.query<HarnessRefinementRecord>(REFINEMENTS_COLLECTION, {
          index: 'by_session',
          values: [filter.sessionId],
        })
      : filter.status !== undefined
        ? await store.query<HarnessRefinementRecord>(REFINEMENTS_COLLECTION, {
            index: 'by_status',
            values: [filter.status],
          })
        : await store.query<HarnessRefinementRecord>(REFINEMENTS_COLLECTION, {
            index: 'by_tenant',
            values: [ctx.tenantId],
          });
  const limit =
    filter.limit !== undefined && Number.isInteger(filter.limit) && filter.limit > 0
      ? Math.min(filter.limit, 200)
      : 100;
  return docs
    .map((d) => d.data)
    .filter((r) => {
      if (filter.scope !== undefined && r.scope !== filter.scope) return false;
      if (filter.sessionId !== undefined && r.sessionId !== filter.sessionId) return false;
      if (filter.status !== undefined && r.status !== filter.status) return false;
      if (filter.layer !== undefined && r.layer !== filter.layer) return false;
      return true;
    })
    .sort((a, b) => compareText(b.updatedAt, a.updatedAt) || compareText(b.id, a.id))
    .slice(0, limit);
}

export async function mutateRefinement(
  rt: HarnessRefinementRuntime,
  ctx: RuntimeContext,
  refinementId: string,
  transform: (current: HarnessRefinementRecord) => {
    readonly next: HarnessRefinementRecord;
    readonly events?: readonly EventInput[];
    readonly extraWrites?: readonly WriteOp[];
  } | undefined
): Promise<HarnessRefinementRecord | undefined> {
  const store = rt.handles.storeFor(ctx);
  for (let attempt = 1; ; attempt++) {
    const doc = await store.get<HarnessRefinementRecord>(REFINEMENTS_COLLECTION, refinementId);
    if (!doc) return undefined;
    const plan = transform(doc.data);
    if (!plan) return doc.data;
    try {
      await store.commit({
        writes: [
          {
            kind: 'put',
            collection: REFINEMENTS_COLLECTION,
            id: refinementId,
            data: plan.next as unknown as Record<string, unknown>,
            expectedVersion: doc.version,
          },
          ...(plan.extraWrites ?? []),
        ],
        ...(plan.events && plan.events.length > 0 ? { events: [...plan.events] } : {}),
      });
      return plan.next;
    } catch (err) {
      if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
    }
  }
}
