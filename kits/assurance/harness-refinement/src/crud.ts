import { CONSTRAINTS_PORT, type ConstraintsPort } from '@neusym/contract-constraints';
import {
  CODE_HARNESS_NOTE_NOT_FOUND,
  CODE_HARNESS_REFINEMENT_NOT_FOUND,
  CODE_HARNESS_SCOPE_FORBIDDEN,
  HARNESS_LAYER_KINDS,
  type DeactivatePromptNoteInput,
  type HarnessComponentDetail,
  type HarnessComponentSummary,
  type HarnessLayerKind,
  type HarnessRefinementRecord,
  type ListHarnessComponentsFilter,
  type PromptNoteRecord,
  type PurgeSessionOverlaysResult,
  type RollbackGlobalInput,
  type RollbackRefinementInput,
  type UpsertPromptNoteInput,
} from '@neusym/contract-harness-refinement';
import { EXECUTOR_PORT, type ExecutorPort } from '@neusym/contract-executor';
import { MEMORY_PORT, type MemoryPort } from '@neusym/contract-memory';
import { MODEL_ROUTER_PORT, type ModelRouterPort } from '@neusym/contract-model-router';
import { PROPOSALS_PORT, type ProposalsPort } from '@neusym/contract-proposals';
import { RELEASES_PORT, type ReleasesPort } from '@neusym/contract-releases';
import { RULES_PORT, type RulesPort } from '@neusym/contract-rules';
import { SKILLS_PORT, type SkillsPort } from '@neusym/contract-skills';
import { compareText, type RuntimeContext, type WriteOp } from '@neusym/sdk';
import {
  MAX_CAS_ATTEMPTS,
  MAX_KEY_CHARS,
  MAX_REASON_CHARS,
  MAX_TITLE_CHARS,
  NOTE_KEY_RE,
  NOTES_COLLECTION,
} from './constants.js';
import {
  advanceTargetFence,
  assertNoLeakedSecrets,
  codedError,
  getStoredNote,
  getStoredRefinement,
  isCasConflict,
  listStoredNotes,
  listStoredRefinements,
  mutateRefinement,
  redactText,
  revertedEvent,
} from './store.js';
import type { HarnessRefinementRuntime } from './types.js';

export async function upsertPromptNote(
  rt: HarnessRefinementRuntime,
  ctx: RuntimeContext,
  input: UpsertPromptNoteInput
): Promise<PromptNoteRecord> {
  const sessionId = (input.sessionId ?? ctx.sessionId ?? '').trim();
  if (sessionId.length === 0) {
    throw new Error('upsertPromptNote requires a non-empty sessionId (either in input or ctx.sessionId).');
  }
  const key = input.key.trim();
  if (!NOTE_KEY_RE.test(key) || key.length > MAX_KEY_CHARS) {
    throw new Error(`Invalid prompt note key "${input.key}": must match ${NOTE_KEY_RE.source}.`);
  }
  const title = input.title.trim().slice(0, MAX_TITLE_CHARS);
  const content = input.content.trim();
  if (title.length === 0 || content.length === 0) {
    throw new Error('upsertPromptNote requires non-empty title and content.');
  }
  if (content.length > rt.maxNoteChars) {
    throw new Error(`Prompt note content (${content.length} chars) exceeds maxNoteChars (${rt.maxNoteChars}).`);
  }
  const ttlMs = input.ttlMs ?? rt.defaultNoteTtlMs;
  if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs < 1000) {
    throw new Error(`Prompt note ttlMs must be >= 1000, got ${ttlMs}.`);
  }

  await assertNoLeakedSecrets(rt, ctx, [title, content]);
  const safeTitle = redactText(rt, ctx, title);
  const safeContent = redactText(rt, ctx, content);
  const store = rt.handles.storeFor(ctx);
  const nowMs = ctx.nowMs();
  const nowIso = ctx.nowIso();

  for (let attempt = 1; ; attempt++) {
    const existingForKey = await store.query<PromptNoteRecord>(NOTES_COLLECTION, {
      index: 'by_session_key',
      values: [sessionId, key],
    });
    const maxVersion = existingForKey.reduce((m, d) => Math.max(m, d.data.version), 0);
    const nextVersion = maxVersion + 1;
    const noteId = `pnote:${sessionId}:${key}:v${nextVersion}`;
    const writes: WriteOp[] = [];

    for (const prev of existingForKey) {
      if (prev.data.active) {
        writes.push({
          kind: 'put',
          collection: NOTES_COLLECTION,
          id: prev.id,
          data: { ...prev.data, active: false, updatedAt: nowIso } as unknown as Record<string, unknown>,
          expectedVersion: prev.version,
        });
      }
    }

    // Enforce bounded active notes per session: evict oldest active notes of other keys if needed.
    const allSessionDocs = await store.query<PromptNoteRecord>(NOTES_COLLECTION, {
      index: 'by_session',
      values: [sessionId],
    });
    const otherActive = allSessionDocs
      .filter((d) => d.data.key !== key && d.data.active && d.data.expiresAtMs > nowMs)
      .sort((a, b) => compareText(a.data.updatedAt, b.data.updatedAt));
    const excess = otherActive.length + 1 - rt.maxNotesPerSession;
    for (let i = 0; i < excess && i < otherActive.length; i++) {
      const victim = otherActive[i]!;
      writes.push({
        kind: 'put',
        collection: NOTES_COLLECTION,
        id: victim.id,
        data: { ...victim.data, active: false, updatedAt: nowIso } as unknown as Record<string, unknown>,
        expectedVersion: victim.version,
      });
    }

    const record: PromptNoteRecord = {
      id: noteId,
      tenantId: ctx.tenantId,
      sessionId,
      key,
      title: safeTitle,
      content: safeContent,
      version: nextVersion,
      active: true,
      expiresAtMs: nowMs + Math.floor(ttlMs),
      ...(input.refinementId !== undefined ? { refinementId: input.refinementId } : {}),
      createdAt: nowIso,
      updatedAt: nowIso,
      ...(ctx.actorId !== undefined ? { createdBy: ctx.actorId } : {}),
    };
    writes.push({
      kind: 'put',
      collection: NOTES_COLLECTION,
      id: noteId,
      data: record as unknown as Record<string, unknown>,
      expectedVersion: 0,
    });

    try {
      await store.commit({ writes });
      await advanceTargetFence(rt, ctx, 'session', sessionId, 'prompt_note', key);
      return record;
    } catch (err) {
      if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
    }
  }
}

export async function deactivatePromptNote(
  rt: HarnessRefinementRuntime,
  ctx: RuntimeContext,
  input: DeactivatePromptNoteInput
): Promise<PromptNoteRecord> {
  const store = rt.handles.storeFor(ctx);
  for (let attempt = 1; ; attempt++) {
    const doc = await store.get<PromptNoteRecord>(NOTES_COLLECTION, input.noteId);
    if (!doc) {
      throw codedError(CODE_HARNESS_NOTE_NOT_FOUND, `Prompt note "${input.noteId}" was not found.`);
    }
    if (!doc.data.active) return doc.data;
    const updated: PromptNoteRecord = { ...doc.data, active: false, updatedAt: ctx.nowIso() };
    try {
      await store.commit({
        writes: [
          {
            kind: 'put',
            collection: NOTES_COLLECTION,
            id: doc.id,
            data: updated as unknown as Record<string, unknown>,
            expectedVersion: doc.version,
          },
        ],
      });
      await advanceTargetFence(rt, ctx, 'session', updated.sessionId, 'prompt_note', updated.key);
      return updated;
    } catch (err) {
      if (!isCasConflict(err) || attempt >= MAX_CAS_ATTEMPTS) throw err;
    }
  }
}

export async function rollbackSessionRefinement(
  rt: HarnessRefinementRuntime,
  ctx: RuntimeContext,
  input: RollbackRefinementInput
): Promise<HarnessRefinementRecord> {
  const reason = input.reason.trim().slice(0, MAX_REASON_CHARS);
  if (reason.length === 0) throw new Error('rollbackSessionRefinement requires a non-empty reason.');
  const existing = await getStoredRefinement(rt, ctx, input.refinementId);
  if (!existing) {
    throw codedError(CODE_HARNESS_REFINEMENT_NOT_FOUND, `Refinement "${input.refinementId}" was not found.`);
  }
  if (existing.scope !== 'session') {
    throw codedError(
      CODE_HARNESS_SCOPE_FORBIDDEN,
      `Refinement "${input.refinementId}" has scope "${existing.scope}"; use host-only rollbackGlobal for global refinements.`
    );
  }
  if (existing.status === 'reverted') return existing;

  // Advance fence first so any in-flight refinement job targeting the same key aborts with FENCE_STALE.
  await advanceTargetFence(rt, ctx, 'session', existing.sessionId, existing.layer, existing.targetKey);
  if (existing.noteId !== undefined) {
    const note = await getStoredNote(rt, ctx, existing.noteId);
    if (note?.active) {
      await deactivatePromptNote(rt, ctx, { noteId: note.id, reason });
    }
  }
  if (existing.memoryClaimId !== undefined) {
    const memory = rt.handles.getPort<MemoryPort>(MEMORY_PORT);
    await memory?.invalidateClaim?.(ctx, existing.memoryClaimId, `Refinement ${existing.id} reverted: ${reason}`).catch(() => undefined);
  }

  const reverted = await mutateRefinement(rt, ctx, existing.id, (curr) => {
    if (curr.status === 'reverted') return undefined;
    const next: HarnessRefinementRecord = {
      ...curr,
      status: 'reverted',
      ...(ctx.actorId !== undefined ? { revertedBy: ctx.actorId } : {}),
      revertedAt: ctx.nowIso(),
      revertReason: redactText(rt, ctx, reason),
      updatedAt: ctx.nowIso(),
    };
    return { next, events: [revertedEvent(ctx, next, next.revertReason!)] };
  });
  return reverted ?? existing;
}

export async function rollbackGlobal(
  rt: HarnessRefinementRuntime,
  ctx: RuntimeContext,
  input: RollbackGlobalInput
): Promise<HarnessRefinementRecord> {
  const reason = input.reason.trim().slice(0, MAX_REASON_CHARS);
  if (reason.length === 0) throw new Error('rollbackGlobal requires a non-empty reason.');
  const existing = await getStoredRefinement(rt, ctx, input.refinementId);
  if (!existing) {
    throw codedError(CODE_HARNESS_REFINEMENT_NOT_FOUND, `Refinement "${input.refinementId}" was not found.`);
  }
  if (existing.scope !== 'global') {
    throw codedError(
      CODE_HARNESS_SCOPE_FORBIDDEN,
      `Refinement "${input.refinementId}" has scope "${existing.scope}"; use rollbackSessionRefinement for session overlays.`
    );
  }
  if (existing.status === 'reverted') return existing;

  await advanceTargetFence(rt, ctx, 'global', undefined, existing.layer, existing.targetKey);
  const releases = rt.handles.getPort<ReleasesPort>(RELEASES_PORT);
  const proposals = rt.handles.getPort<ProposalsPort>(PROPOSALS_PORT);

  if (existing.releaseId !== undefined && releases) {
    const rel = await releases.getRelease(ctx, existing.releaseId);
    if (rel) {
      if (rel.state === 'active') {
        await releases.rollback(ctx, { name: rel.name, reason });
      } else if (rel.state !== 'revoked' && rel.state !== 'rolled_back') {
        await releases.revokeRelease(ctx, { releaseId: rel.id, reason });
      }
    }
  } else if (existing.proposalId !== undefined && proposals) {
    const prop = await proposals.getProposal(ctx, existing.proposalId);
    if (prop && prop.state !== 'rejected' && prop.state !== 'adopted' && prop.state !== 'superseded' && prop.state !== 'failed') {
      await proposals.rejectProposal(ctx, { proposalId: prop.id, reason });
    }
  }

  const reverted = await mutateRefinement(rt, ctx, existing.id, (curr) => {
    if (curr.status === 'reverted') return undefined;
    const next: HarnessRefinementRecord = {
      ...curr,
      status: 'reverted',
      ...(ctx.actorId !== undefined ? { revertedBy: ctx.actorId } : {}),
      revertedAt: ctx.nowIso(),
      revertReason: redactText(rt, ctx, reason),
      updatedAt: ctx.nowIso(),
    };
    return { next, events: [revertedEvent(ctx, next, next.revertReason!)] };
  });
  return reverted ?? existing;
}

export async function purgeSessionOverlays(
  rt: HarnessRefinementRuntime,
  ctx: RuntimeContext,
  sessionId: string,
  reason = 'Session overlay purge'
): Promise<PurgeSessionOverlaysResult> {
  const sid = sessionId.trim();
  if (sid.length === 0) throw new Error('purgeSessionOverlays requires a non-empty sessionId.');
  const activeNotes = await listStoredNotes(rt, ctx, {
    sessionId: sid,
    activeOnly: true,
    includeExpired: true,
    limit: 200,
  });
  let deactivatedNotes = 0;
  for (const note of activeNotes) {
    await deactivatePromptNote(rt, ctx, { noteId: note.id, reason });
    deactivatedNotes++;
  }
  // Invalidate any episodic memory claims admitted by this session's refinements and fence off
  // queued session refinement jobs so purged sessions leave no lingering overlays or claims.
  const sessionRefs = await listStoredRefinements(rt, ctx, { sessionId: sid, limit: 200 });
  const memory = rt.handles.getPort<MemoryPort>(MEMORY_PORT);
  const fencedKeys = new Set<string>();
  for (const ref of sessionRefs) {
    if (ref.memoryClaimId !== undefined && memory?.invalidateClaim) {
      await memory.invalidateClaim(ctx, ref.memoryClaimId, `Session ${sid} purged: ${reason}`).catch(() => undefined);
    }
    if (ref.status === 'queued') {
      const fk = `${ref.layer}:${ref.targetKey}`;
      if (!fencedKeys.has(fk)) {
        fencedKeys.add(fk);
        await advanceTargetFence(rt, ctx, 'session', sid, ref.layer, ref.targetKey);
      }
    }
  }
  return { sessionId: sid, deactivatedNotes };
}

export async function listComponents(
  rt: HarnessRefinementRuntime,
  ctx: RuntimeContext,
  filter: ListHarnessComponentsFilter = {}
): Promise<readonly HarnessComponentSummary[]> {
  const layers: readonly HarnessLayerKind[] = filter.layer ? [filter.layer] : HARNESS_LAYER_KINDS;
  const out: HarnessComponentSummary[] = [];

  for (const layer of layers) {
    if (layer === 'prompt_note') {
      const notes = await listStoredNotes(rt, ctx, {
        ...(filter.sessionId !== undefined ? { sessionId: filter.sessionId } : {}),
        ...(filter.activeOnly !== undefined ? { activeOnly: filter.activeOnly } : {}),
      });
      for (const n of notes) {
        out.push({
          layer: 'prompt_note',
          id: n.id,
          name: n.key,
          version: n.version,
          active: n.active,
          scope: 'session',
          sessionId: n.sessionId,
          summary: n.title,
          updatedAt: n.updatedAt,
        });
      }
      continue;
    }

    if (layer === 'agent_def') {
      const executor = rt.handles.getPort<ExecutorPort>(EXECUTOR_PORT);
      if (!executor?.listAgentDefs) continue;
      const defs = await executor.listAgentDefs(ctx);
      const activeByName = new Map<string, string>();
      if (executor.getActiveAgentDef) {
        for (const name of new Set(defs.map((d) => d.name))) {
          const ptr = await executor.getActiveAgentDef(ctx, name);
          if (ptr) activeByName.set(name, ptr.agentDefId);
        }
      }
      for (const d of defs) {
        const active = activeByName.get(d.name) === d.id;
        if (filter.activeOnly === true && !active) continue;
        out.push({
          layer: 'agent_def',
          id: d.id,
          name: d.name,
          version: d.version,
          active,
          scope: 'global',
          summary: d.instructions.slice(0, 120),
          updatedAt: d.createdAt,
        });
      }
      continue;
    }

    if (layer === 'skill') {
      const skills = rt.handles.getPort<SkillsPort>(SKILLS_PORT);
      if (!skills) continue;
      const activeIds = new Set((await skills.listActiveSkills(ctx)).map((s) => s.id));
      const all = filter.activeOnly === true ? await skills.listActiveSkills(ctx) : await skills.listSkills(ctx);
      for (const s of all) {
        const active = activeIds.has(s.id);
        out.push({
          layer: 'skill',
          id: s.id,
          name: s.name,
          version: s.version,
          active,
          scope: 'global',
          summary: s.title,
          updatedAt: s.createdAt,
        });
      }
      continue;
    }

    if (layer === 'memory') {
      const memory = rt.handles.getPort<MemoryPort>(MEMORY_PORT);
      if (!memory) continue;
      const claims = await memory.queryClaims(ctx, {
        statuses: filter.activeOnly === true ? ['verified'] : ['candidate', 'verified'],
        limit: 50,
      });
      for (const c of claims) {
        out.push({
          layer: 'memory',
          id: c.id,
          name: c.title ?? c.id,
          active: c.status === 'verified',
          scope: 'global',
          summary: `${c.kind} (${c.status})`,
          updatedAt: c.createdAt,
        });
      }
      continue;
    }

    if (layer === 'constraint_set') {
      const constraints = rt.handles.getPort<ConstraintsPort>(CONSTRAINTS_PORT);
      if (!constraints) continue;
      const activeIds = new Set((await constraints.listActiveConstraintSets(ctx)).map((c) => c.id));
      const all =
        filter.activeOnly === true
          ? await constraints.listActiveConstraintSets(ctx)
          : await constraints.listConstraintSets(ctx);
      for (const c of all) {
        out.push({
          layer: 'constraint_set',
          id: c.id,
          name: c.name,
          version: c.version,
          active: activeIds.has(c.id),
          scope: 'global',
          summary: `${c.entries.length} constraint entry/entries`,
          updatedAt: c.createdAt,
        });
      }
      continue;
    }

    if (layer === 'rule_table') {
      const rules = rt.handles.getPort<RulesPort>(RULES_PORT);
      if (!rules) continue;
      const activeIds = new Set((await rules.listActiveRuleTables(ctx)).map((r) => r.id));
      const all =
        filter.activeOnly === true ? await rules.listActiveRuleTables(ctx) : await rules.listRuleTables(ctx);
      for (const r of all) {
        out.push({
          layer: 'rule_table',
          id: r.id,
          name: r.name,
          version: r.version,
          active: activeIds.has(r.id),
          scope: 'global',
          summary: `${r.rules.length} rule(s) (${r.domain})`,
          updatedAt: r.createdAt,
        });
      }
      continue;
    }

    if (layer === 'model_route') {
      const router = rt.handles.getPort<ModelRouterPort>(MODEL_ROUTER_PORT);
      if (!router) continue;
      if (router.listRouteVersions) {
        const versions = await router.listRouteVersions(ctx);
        for (const v of versions) {
          const activePtr = router.getActiveRouteVersion ? await router.getActiveRouteVersion(ctx, v.name) : undefined;
          const active = activePtr?.routeVersionId === v.id;
          if (filter.activeOnly === true && !active) continue;
          out.push({
            layer: 'model_route',
            id: v.id,
            name: v.name,
            version: v.version,
            active,
            scope: 'global',
            updatedAt: v.createdAt,
          });
        }
      } else {
        for (const r of await router.listRoutes(ctx)) {
          out.push({
            layer: 'model_route',
            id: r.id,
            name: r.id,
            active: true,
            scope: 'global',
          });
        }
      }
    }
  }

  const limit =
    filter.limit !== undefined && Number.isInteger(filter.limit) && filter.limit > 0
      ? Math.min(filter.limit, 200)
      : 100;
  return out.slice(0, limit);
}

export async function getComponent(
  rt: HarnessRefinementRuntime,
  ctx: RuntimeContext,
  layer: HarnessLayerKind,
  id: string
): Promise<HarnessComponentDetail | undefined> {
  if (layer === 'prompt_note') {
    const n = await getStoredNote(rt, ctx, id);
    if (!n) return undefined;
    return {
      layer: 'prompt_note',
      id: n.id,
      name: n.key,
      version: n.version,
      active: n.active,
      scope: 'session',
      sessionId: n.sessionId,
      summary: n.title,
      updatedAt: n.updatedAt,
      spec: n as unknown as Readonly<Record<string, unknown>>,
    };
  }
  if (layer === 'agent_def') {
    const executor = rt.handles.getPort<ExecutorPort>(EXECUTOR_PORT);
    const d = await executor?.getAgentDef?.(ctx, id);
    if (!d) return undefined;
    const active = (await executor?.getActiveAgentDef?.(ctx, d.name))?.agentDefId === d.id;
    return {
      layer: 'agent_def',
      id: d.id,
      name: d.name,
      version: d.version,
      active,
      scope: 'global',
      summary: d.instructions.slice(0, 120),
      updatedAt: d.createdAt,
      spec: d as unknown as Readonly<Record<string, unknown>>,
    };
  }
  if (layer === 'skill') {
    const skills = rt.handles.getPort<SkillsPort>(SKILLS_PORT);
    const s = await skills?.getSkill(ctx, id);
    if (!s) return undefined;
    const active = (await skills?.getActiveSkill(ctx, s.name))?.skillVersionId === s.id;
    return {
      layer: 'skill',
      id: s.id,
      name: s.name,
      version: s.version,
      active,
      scope: 'global',
      summary: s.title,
      updatedAt: s.createdAt,
      spec: s as unknown as Readonly<Record<string, unknown>>,
    };
  }
  if (layer === 'memory') {
    const memory = rt.handles.getPort<MemoryPort>(MEMORY_PORT);
    const claims = memory ? await memory.queryClaims(ctx, { limit: 200 }) : [];
    const c = claims.find((x) => x.id === id);
    if (!c) return undefined;
    return {
      layer: 'memory',
      id: c.id,
      name: c.title ?? c.id,
      active: c.status === 'verified',
      scope: 'global',
      summary: `${c.kind} (${c.status})`,
      updatedAt: c.createdAt,
      spec: c as unknown as Readonly<Record<string, unknown>>,
    };
  }
  if (layer === 'constraint_set') {
    const constraints = rt.handles.getPort<ConstraintsPort>(CONSTRAINTS_PORT);
    const c = await constraints?.getConstraintSet(ctx, id);
    if (!c) return undefined;
    const active = (await constraints?.getActiveConstraintSet(ctx, c.name))?.constraintSetVersionId === c.id;
    return {
      layer: 'constraint_set',
      id: c.id,
      name: c.name,
      version: c.version,
      active,
      scope: 'global',
      summary: `${c.entries.length} constraint entry/entries`,
      updatedAt: c.createdAt,
      spec: c as unknown as Readonly<Record<string, unknown>>,
    };
  }
  if (layer === 'rule_table') {
    const rules = rt.handles.getPort<RulesPort>(RULES_PORT);
    const r = await rules?.getRuleTable(ctx, id);
    if (!r) return undefined;
    const active = (await rules?.getActiveRuleTable(ctx, r.name))?.ruleTableVersionId === r.id;
    return {
      layer: 'rule_table',
      id: r.id,
      name: r.name,
      version: r.version,
      active,
      scope: 'global',
      summary: `${r.rules.length} rule(s) (${r.domain})`,
      updatedAt: r.createdAt,
      spec: r as unknown as Readonly<Record<string, unknown>>,
    };
  }
  if (layer === 'model_route') {
    const router = rt.handles.getPort<ModelRouterPort>(MODEL_ROUTER_PORT);
    if (!router) return undefined;
    const rv = await router.getRouteVersion?.(ctx, id);
    if (rv) {
      const active = (await router.getActiveRouteVersion?.(ctx, rv.name))?.routeVersionId === rv.id;
      return {
        layer: 'model_route',
        id: rv.id,
        name: rv.name,
        version: rv.version,
        active,
        scope: 'global',
        updatedAt: rv.createdAt,
        spec: rv as unknown as Readonly<Record<string, unknown>>,
      };
    }
    const route = await router.getRoute(ctx, id);
    if (!route) return undefined;
    return {
      layer: 'model_route',
      id: route.id,
      name: route.id,
      active: true,
      scope: 'global',
      spec: route as unknown as Readonly<Record<string, unknown>>,
    };
  }
  return undefined;
}
