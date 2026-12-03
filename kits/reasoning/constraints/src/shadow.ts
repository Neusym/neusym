import type { ConstraintSetVersionRecord } from '@neusym/contract-constraints';
import { StoreError, type RuntimeContext, type TenantStoreView } from '@neusym/sdk';
import {
  CODE_SHADOW_OVERRIDE_CONFLICT,
  COLLECTION,
  MAX_CAS_ATTEMPTS,
  SHADOW_OVERRIDE_RETENTION_MS,
  SHADOW_SWEEP_LIMIT,
} from './constants.js';
import { codedError, shadowDocIdFor } from './helpers.js';
import type { ConstraintsRuntime, StoredShadowOverrides } from './types.js';

/*
 * Per-trace shadow evaluation overrides (consulted ONLY when ctx.mode === 'shadow'). They live in
 * the store, not in this process: a replay task queued under the replay's trace may run on another
 * process sharing the store (a worker), and it must be held to the same candidate sets.
 */

/** The candidate version ids bound for `ctx.traceId`, one per set name. */
export const shadowCandidateIdsFor = async (rt: ConstraintsRuntime, ctx: RuntimeContext): Promise<readonly string[]> => {
  const doc = await rt.handles.storeFor(ctx).get<StoredShadowOverrides>(COLLECTION, shadowDocIdFor(ctx.traceId));
  if (!doc || doc.data.kind !== 'shadow') return [];
  return doc.data.candidates.map((c) => c.versionId);
};

/** Drops the shadow overrides of traces not written for `SHADOW_OVERRIDE_RETENTION_MS` (best effort). */
const sweepStaleOverrides = async (store: TenantStoreView, nowMs: number): Promise<void> => {
  try {
    const stale = (
      await store.query<StoredShadowOverrides>(COLLECTION, { index: 'by_kind', values: ['shadow'], limit: SHADOW_SWEEP_LIMIT })
    ).filter((d) => d.data.kind === 'shadow' && d.data.updatedAtMs <= nowMs - SHADOW_OVERRIDE_RETENTION_MS);
    if (stale.length === 0) return;
    await store.commit({
      writes: stale.map((d) => ({ kind: 'delete' as const, collection: COLLECTION, id: d.id, expectedVersion: d.version })),
    });
  } catch {
    // The next trace's first override sweeps again.
  }
};

/**
 * Binds `cand` for `ctx.traceId` beside the candidates of other sets already bound there, or clears
 * every candidate of the trace (`undefined`). A second version of a set already bound for the trace
 * fails (`SHADOW_OVERRIDE_CONFLICT`).
 */
export const bindShadowCandidate = async (
  rt: ConstraintsRuntime,
  ctx: RuntimeContext,
  cand: ConstraintSetVersionRecord | undefined
): Promise<void> => {
  const store = rt.handles.storeFor(ctx);
  const id = shadowDocIdFor(ctx.traceId);
  for (let attempt = 1; ; attempt++) {
    const doc = await store.get<StoredShadowOverrides>(COLLECTION, id);
    try {
      if (!cand) {
        if (doc) await store.commit({ writes: [{ kind: 'delete', collection: COLLECTION, id, expectedVersion: doc.version }] });
        return;
      }
      const bound = doc?.data.kind === 'shadow' ? doc.data.candidates : [];
      const same = bound.find((c) => c.name === cand.name);
      if (same !== undefined && same.versionId !== cand.id) {
        throw codedError(
          CODE_SHADOW_OVERRIDE_CONFLICT,
          `Constraint set "${cand.name}" already has shadow candidate "${same.versionId}" for this trace; "${cand.id}" was not bound.`
        );
      }
      const data: StoredShadowOverrides = {
        kind: 'shadow',
        traceId: ctx.traceId,
        candidates: same !== undefined ? bound : [...bound, { name: cand.name, versionId: cand.id }],
        updatedAtMs: ctx.nowMs(),
      };
      await store.commit({
        writes: [
          {
            kind: 'put',
            collection: COLLECTION,
            id,
            data: data as unknown as Record<string, unknown>,
            expectedVersion: doc?.version ?? 0,
          },
        ],
      });
      if (!doc) await sweepStaleOverrides(store, ctx.nowMs());
      return;
    } catch (err) {
      if (!(err instanceof StoreError && err.code === 'CAS_CONFLICT') || attempt >= MAX_CAS_ATTEMPTS) throw err;
    }
  }
};
