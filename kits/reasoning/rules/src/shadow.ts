import type { RuleTableVersionRecord } from '@neusym/contract-rules';
import type { RuntimeContext, TenantStoreView } from '@neusym/sdk';
import {
  CODE_SHADOW_OVERRIDE_CONFLICT,
  COLLECTION,
  MAX_CAS_ATTEMPTS,
  SHADOW_OVERRIDE_RETENTION_MS,
  SHADOW_SWEEP_LIMIT,
} from './constants.js';
import { isCasConflict, shadowDocId } from './helpers.js';
import type { RulesRuntime, StoredShadowOverrides } from './types.js';

/*
 * Per-trace shadow evaluation overrides (consulted ONLY when ctx.mode === 'shadow'). They live in
 * the store, not in this process: a replay task queued under the replay's trace may run on another
 * process sharing the store (a worker), and its guards must enforce the same candidate tables.
 * Reading them is a store read, so guard Phase 1 may.
 */

/** The candidate version ids bound for `ctx.traceId`, one per table name. */
export const shadowCandidateIdsFor = async (rt: RulesRuntime, ctx: RuntimeContext): Promise<readonly string[]> => {
  const doc = await rt.handles.storeFor(ctx).get<StoredShadowOverrides>(COLLECTION, shadowDocId(ctx.traceId));
  if (!doc || doc.data.kind !== 'shadow') return [];
  return doc.data.candidates.map((c) => c.ruleTableVersionId);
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
 * Binds `cand` for `ctx.traceId` beside the candidates of other tables already bound there, or
 * clears every candidate of the trace (`undefined`). A second version of a table already bound for
 * the trace fails (`SHADOW_OVERRIDE_CONFLICT`).
 */
export const bindShadowCandidate = async (
  rt: RulesRuntime,
  ctx: RuntimeContext,
  cand: RuleTableVersionRecord | undefined
): Promise<void> => {
  const store = rt.handles.storeFor(ctx);
  const id = shadowDocId(ctx.traceId);
  for (let attempt = 1; ; attempt++) {
    const doc = await store.get<StoredShadowOverrides>(COLLECTION, id);
    try {
      if (!cand) {
        if (doc) await store.commit({ writes: [{ kind: 'delete', collection: COLLECTION, id, expectedVersion: doc.version }] });
        return;
      }
      const bound = doc?.data.kind === 'shadow' ? doc.data.candidates : [];
      const same = bound.find((c) => c.name === cand.name);
      if (same !== undefined && same.ruleTableVersionId !== cand.id) {
        throw Object.assign(
          new Error(`Rule table "${cand.name}" already has shadow candidate "${same.ruleTableVersionId}" for this trace; "${cand.id}" was not bound.`),
          { code: CODE_SHADOW_OVERRIDE_CONFLICT, retryable: false }
        );
      }
      const data: StoredShadowOverrides = {
        kind: 'shadow',
        traceId: ctx.traceId,
        candidates: same !== undefined ? bound : [...bound, { name: cand.name, ruleTableVersionId: cand.id }],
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
      if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
    }
  }
};
