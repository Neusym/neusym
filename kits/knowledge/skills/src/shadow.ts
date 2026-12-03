import type { SkillVersionRecord } from '@neusym/contract-skills';
import { CODE_TRIAL_TARGET_NOT_FOUND } from '@neusym/contract-tasks';
import type { RuntimeContext, TenantStoreView } from '@neusym/sdk';
import {
  CODE_SHADOW_OVERRIDE_CONFLICT,
  COLLECTION,
  MAX_CAS_ATTEMPTS,
  SHADOW_OVERRIDE_RETENTION_MS,
  SHADOW_SWEEP_LIMIT,
} from './constants.js';
import { isCasConflict, shadowDocId } from './helpers.js';
import { getSkill } from './store.js';
import type { SkillsRuntime, StoredShadowOverrides } from './types.js';

/*
 * Per-trace shadow evaluation overrides (consulted ONLY when ctx.mode === 'shadow'). They live in
 * the store, not in this process: a replay task queued under the replay's trace may run on another
 * process sharing the store (a worker), and it must evaluate the same candidates.
 */

/** The candidate versions bound for `ctx.traceId`, one per skill name. */
export const shadowCandidatesFor = async (rt: SkillsRuntime, ctx: RuntimeContext): Promise<SkillVersionRecord[]> => {
  const doc = await rt.handles.storeFor(ctx).get<StoredShadowOverrides>(COLLECTION, shadowDocId(ctx.traceId));
  if (!doc || doc.data.kind !== 'shadow') return [];
  const cands: SkillVersionRecord[] = [];
  for (const c of doc.data.candidates) {
    const cand = await getSkill(rt, ctx, c.skillVersionId);
    if (cand) cands.push(cand);
  }
  return cands;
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
 * Binds `skillVersionId` for `ctx.traceId` beside the candidates of other skills already bound
 * there, or clears every candidate of the trace (`undefined`). An unknown version fails
 * (`TRIAL_TARGET_NOT_FOUND`) instead of replaying the active version under its name, and a second
 * version of a skill already bound for the trace fails (`SHADOW_OVERRIDE_CONFLICT`).
 */
export const setShadowOverride = async (
  rt: SkillsRuntime,
  ctx: RuntimeContext,
  skillVersionId: string | undefined
): Promise<void> => {
  const store = rt.handles.storeFor(ctx);
  const id = shadowDocId(ctx.traceId);
  const cand = skillVersionId === undefined ? undefined : await getSkill(rt, ctx, skillVersionId);
  if (skillVersionId !== undefined && !cand) {
    throw Object.assign(new Error(`Shadow candidate skill "${skillVersionId}" was not found.`), {
      code: CODE_TRIAL_TARGET_NOT_FOUND,
      retryable: false,
    });
  }
  for (let attempt = 1; ; attempt++) {
    const doc = await store.get<StoredShadowOverrides>(COLLECTION, id);
    try {
      if (!cand) {
        if (doc) await store.commit({ writes: [{ kind: 'delete', collection: COLLECTION, id, expectedVersion: doc.version }] });
        return;
      }
      const bound = doc?.data.kind === 'shadow' ? doc.data.candidates : [];
      const same = bound.find((c) => c.name === cand.name);
      if (same !== undefined && same.skillVersionId !== cand.id) {
        throw Object.assign(
          new Error(`Skill "${cand.name}" already has shadow candidate "${same.skillVersionId}" for this trace; "${cand.id}" was not bound.`),
          { code: CODE_SHADOW_OVERRIDE_CONFLICT, retryable: false }
        );
      }
      const data: StoredShadowOverrides = {
        kind: 'shadow',
        traceId: ctx.traceId,
        candidates: same !== undefined ? bound : [...bound, { name: cand.name, skillVersionId: cand.id }],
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
