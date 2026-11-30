import { SEARCH_INDEX_PORT, type SearchIndexKitPort } from '@neusym/contract-search-index';
import {
  EVENT_MEMORY_CHANGED,
  POINT_MEMORY_ADMIT,
  type AdmitClaimInput,
  type AdmitClaimResult,
  type DecaySweepResult,
  type MemoryAdmitInput,
  type MemoryChangedPayload,
  type MemoryClaimRecord,
  type MemoryClaimStatus,
  type MemoryPort,
  type QueryClaimsInput,
} from '@neusym/contract-memory';
import { sha256Hex, stableJson, type RuntimeContext } from '@neusym/sdk';
import { CLAIMS_COLLECTION, INDEX_KIND_MEMORY_CLAIM, MAX_QUERY_HITS, MEMORY_KIT, WITHHELD_TEXT } from './constants.js';
import {
  claimNotFound,
  isClaimVisible,
  isSweptOut,
  normalizeScopeSets,
  renderClaimText,
  replacementRefusal,
} from './helpers.js';
import { invalidateDocs, resolveScope, upsertInIndex } from './indexing.js';
import type { MemoryRuntime } from './types.js';

export function createMemoryPort(rt: MemoryRuntime): MemoryPort {
  const { handles, defaultClaimStatus } = rt;

  const sweep = async (ctx: RuntimeContext): Promise<DecaySweepResult> => {
    const store = handles.storeFor(ctx);
    const docs = await store.query<MemoryClaimRecord>(CLAIMS_COLLECTION, {
      index: 'by_status',
      values: ['candidate'],
    });
    const tenantDocs = docs.filter((d) => d.data.tenantId === ctx.tenantId && d.data.status === 'candidate');
    const nowMs = ctx.nowMs();
    const toInvalidate = tenantDocs.filter((doc) =>
      isSweptOut(doc.data, nowMs, rt.decayHalfLifeDays, rt.minDecayConfidence)
    );
    if (toInvalidate.length > 0) {
      await invalidateDocs(rt, ctx, toInvalidate, 'ttl_decayed');
    }
    return {
      scanned: tenantDocs.length,
      invalidated: toInvalidate.length,
      invalidatedClaimIds: toInvalidate.map((d) => d.id),
    };
  };

  /**
   * Runs `sweep` for the tenant at most once per `sweepIntervalMs` (per kit instance), on a live
   * call, so expired and decayed candidates leave the store and `search-index@1` without a host calling
   * `decaySweep`. Never from a shadow or simulation context, and a failed sweep never fails the call.
   */
  const sweepIfDue = async (ctx: RuntimeContext): Promise<void> => {
    if (rt.sweepIntervalMs <= 0 || (ctx.mode ?? 'live') !== 'live') return;
    const nowMs = ctx.nowMs();
    const last = rt.lastSweepMsByTenant.get(ctx.tenantId);
    if (last !== undefined && nowMs - last < rt.sweepIntervalMs) return;
    rt.lastSweepMsByTenant.set(ctx.tenantId, nowMs);
    try {
      await sweep(ctx);
    } catch {
      // The next due call tries again; reads already leave swept-out claims out.
      rt.lastSweepMsByTenant.delete(ctx.tenantId);
    }
  };

  const port: MemoryPort = {
    async admitClaim(ctx: RuntimeContext, input: AdmitClaimInput): Promise<AdmitClaimResult> {
      await sweepIfDue(ctx);
      const scope = await resolveScope(rt, ctx);
      if (scope?.revoked === true) {
        return {
          admitted: false,
          code: 'ACTOR_SCOPE_REVOKED',
          reason: `Actor "${ctx.actorId}" scopes are revoked.`,
        };
      }

      if (input.scope === 'actor' && !ctx.actorId) {
        return {
          admitted: false,
          code: 'ACTOR_SCOPE_REQUIRES_ACTOR',
          reason: 'An actor-scoped memory claim needs an actor to own it.',
        };
      }

      const store = handles.storeFor(ctx);
      const claimId = input.id?.trim() || handles.ids.next('mem');
      const existing = await store.get<MemoryClaimRecord>(CLAIMS_COLLECTION, claimId);
      if (existing) {
        const refusal = replacementRefusal(existing.data, ctx, scope);
        if (refusal) return { admitted: false, ...refusal };
      }
      const recalled = [...new Set(input.recalledClaimIds ?? [])];
      const derivedFrom = [...new Set(input.derivedFromClaimIds ?? [])];
      const contradicts = [...new Set((input.contradictsClaimIds ?? []).map((c) => c.trim()).filter(Boolean))];
      const confidence =
        typeof input.confidence === 'number' && Number.isFinite(input.confidence)
          ? Math.max(0, Math.min(1, input.confidence))
          : undefined;
      const expiresAtMs =
        typeof input.expiresAtMs === 'number' && Number.isFinite(input.expiresAtMs)
          ? Math.floor(input.expiresAtMs)
          : undefined;
      const supersedesClaimId =
        typeof input.supersedesClaimId === 'string' && input.supersedesClaimId.trim().length > 0
          ? input.supersedesClaimId.trim()
          : undefined;
      const requiredScopeSets = normalizeScopeSets(input.requiredScopeSets);

      if (recalled.includes(claimId) || derivedFrom.includes(claimId)) {
        return {
          admitted: false,
          code: 'ANTI_ECHO_LOOP',
          reason: `Memory claim "${claimId}" cannot cite itself in recalledClaimIds or derivedFromClaimIds.`,
        };
      }

      // A claim derived from an unverified claim echoes it as much as one recalling it does.
      const cited = [...new Set([...recalled, ...derivedFrom])];
      if (cited.length > 0) {
        const incomingHash = sha256Hex(stableJson(input.content));
        for (const recalledId of cited) {
          const recalledDoc = await store.get<MemoryClaimRecord>(CLAIMS_COLLECTION, recalledId);
          if (
            recalledDoc &&
            recalledDoc.data.status === 'candidate' &&
            sha256Hex(stableJson(recalledDoc.data.content)) === incomingHash
          ) {
            return {
              admitted: false,
              code: 'ANTI_ECHO_DUPLICATE',
              reason: `Memory claim "${claimId}" echoes unverified candidate claim "${recalledId}".`,
            };
          }
        }
      }

      // Episodes and preferences ALWAYS enter as candidates; facts use kit config (default 'candidate').
      const initialStatus: MemoryClaimStatus =
        input.kind === 'episode' || input.kind === 'preference' ? 'candidate' : defaultClaimStatus;
      const resolvedScope = input.scope ?? (input.kind === 'preference' && ctx.actorId ? 'actor' : 'tenant');

      // contract review #9: a memory.admit guard sees everything that is stored and can reach
      // context: the title as well as the content, the scope, and what the claim derives from.
      const admitInput: MemoryAdmitInput = {
        claimId,
        ...(input.title !== undefined ? { title: input.title } : {}),
        content: input.content,
        source: input.source,
        kind: input.kind,
        scope: resolvedScope,
        ...(input.sourceId !== undefined ? { sourceId: input.sourceId } : {}),
        ...(input.allowedScopes !== undefined ? { allowedScopes: input.allowedScopes } : {}),
        ...(requiredScopeSets !== undefined ? { requiredScopeSets } : {}),
        ...(ctx.actorId !== undefined ? { actorId: ctx.actorId } : {}),
        ...(recalled.length > 0 ? { recalledClaimIds: recalled } : {}),
        ...(derivedFrom.length > 0 ? { derivedFromClaimIds: derivedFrom } : {}),
        ...(confidence !== undefined ? { confidence } : {}),
        ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
        ...(supersedesClaimId !== undefined ? { supersedesClaimId } : {}),
        ...(contradicts.length > 0 ? { contradictsClaimIds: contradicts } : {}),
      };

      const guardRes = await handles.runGuards(POINT_MEMORY_ADMIT, ctx, admitInput);
      if (guardRes.decision !== 'allow') {
        return {
          admitted: false,
          code: guardRes.code ?? 'MEMORY_ADMIT_DENIED',
          reason: guardRes.reason ?? 'Memory admission guard refused claim.',
          ...(guardRes.decidedBy !== undefined ? { decidedBy: guardRes.decidedBy } : {}),
        };
      }

      const now = ctx.nowIso();
      const claim: MemoryClaimRecord = {
        id: claimId,
        tenantId: ctx.tenantId,
        kind: input.kind,
        status: initialStatus,
        ...(input.title !== undefined ? { title: input.title } : {}),
        content: structuredClone(input.content),
        source: input.source,
        ...(input.sourceId !== undefined ? { sourceId: input.sourceId } : {}),
        ...(ctx.runId !== undefined ? { runId: ctx.runId } : {}),
        ...(ctx.actorId !== undefined ? { actorId: ctx.actorId } : {}),
        scope: resolvedScope,
        ...(input.allowedScopes !== undefined ? { allowedScopes: [...input.allowedScopes] } : {}),
        ...(requiredScopeSets !== undefined ? { requiredScopeSets } : {}),
        ...(recalled.length > 0 ? { recalledClaimIds: recalled } : {}),
        ...(derivedFrom.length > 0 ? { derivedFromClaimIds: derivedFrom } : {}),
        ...(confidence !== undefined ? { confidence } : {}),
        ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
        ...(existing?.data.lastRecalledAtMs !== undefined
          ? { lastRecalledAtMs: existing.data.lastRecalledAtMs }
          : {}),
        ...(supersedesClaimId !== undefined ? { supersedesClaimId } : {}),
        ...(contradicts.length > 0 ? { contradictsClaimIds: contradicts } : {}),
        createdAt: existing?.data.createdAt ?? now,
        updatedAt: now,
      };

      const payload: MemoryChangedPayload = {
        claimId: claim.id,
        action: existing ? 'updated' : 'added',
        ...(claim.sourceId !== undefined ? { sourceId: claim.sourceId } : {}),
        kind: claim.kind,
      };

      await store.commit({
        writes: [
          {
            kind: 'put',
            collection: CLAIMS_COLLECTION,
            id: claim.id,
            data: claim as unknown as Record<string, unknown>,
            expectedVersion: existing?.version ?? 0,
          },
        ],
        events: [
          {
            type: EVENT_MEMORY_CHANGED,
            source: MEMORY_KIT.id,
            traceId: ctx.traceId,
            payload,
          },
        ],
      });

      await upsertInIndex(rt, ctx, claim);
      return { admitted: true, claim };
    },

    async verifyClaim(ctx: RuntimeContext, claimId: string): Promise<MemoryClaimRecord> {
      const store = handles.storeFor(ctx);
      const existing = await store.get<MemoryClaimRecord>(CLAIMS_COLLECTION, claimId);
      // A claim the caller cannot read is one it cannot vouch for, and its existence stays hidden.
      if (!existing || !isClaimVisible(existing.data, ctx, await resolveScope(rt, ctx))) {
        throw claimNotFound(claimId);
      }
      if (existing.data.status === 'invalidated') {
        throw new Error(`Memory claim "${claimId}" has been invalidated and cannot be verified.`);
      }
      if (existing.data.status === 'verified') {
        return existing.data;
      }
      const now = ctx.nowIso();
      const updated: MemoryClaimRecord = {
        ...existing.data,
        status: 'verified',
        updatedAt: now,
        verifiedAt: now,
        ...(ctx.actorId !== undefined ? { verifiedBy: ctx.actorId } : {}),
      };
      const payload: MemoryChangedPayload = {
        claimId,
        action: 'verified',
        ...(updated.sourceId !== undefined ? { sourceId: updated.sourceId } : {}),
        kind: updated.kind,
      };
      await store.commit({
        writes: [
          {
            kind: 'put',
            collection: CLAIMS_COLLECTION,
            id: claimId,
            data: updated as unknown as Record<string, unknown>,
            expectedVersion: existing.version,
          },
        ],
        events: [
          {
            type: EVENT_MEMORY_CHANGED,
            source: MEMORY_KIT.id,
            traceId: ctx.traceId,
            payload,
          },
        ],
      });
      await upsertInIndex(rt, ctx, updated);
      return updated;
    },

    async invalidateClaim(
      ctx: RuntimeContext,
      claimId: string,
      reason = 'invalidated'
    ): Promise<MemoryClaimRecord> {
      const store = handles.storeFor(ctx);
      const existing = await store.get<MemoryClaimRecord>(CLAIMS_COLLECTION, claimId);
      if (!existing) {
        throw claimNotFound(claimId);
      }
      // Withdrawing a claim is always safe, and cleanup (a revoked scope, an invalidated
      // consolidation) must reach claims its context cannot read. Such a caller learns nothing of
      // the claim back: its content, title and source are withheld from the record returned.
      const visible = isClaimVisible(existing.data, ctx, await resolveScope(rt, ctx));
      const withheld = (claim: MemoryClaimRecord): MemoryClaimRecord => {
        if (visible) return claim;
        const { title: _title, sourceId: _sourceId, recalledClaimIds: _r, derivedFromClaimIds: _d, ...rest } = claim;
        return { ...rest, content: null, source: 'withheld' };
      };
      if (existing.data.status === 'invalidated') return withheld(existing.data);
      await invalidateDocs(rt, ctx, [existing], reason);
      return withheld((await store.get<MemoryClaimRecord>(CLAIMS_COLLECTION, claimId))!.data);
    },

    async getClaim(ctx: RuntimeContext, claimId: string): Promise<MemoryClaimRecord | undefined> {
      const scope = await resolveScope(rt, ctx);
      const doc = await handles.storeFor(ctx).get<MemoryClaimRecord>(CLAIMS_COLLECTION, claimId);
      if (!doc) return undefined;
      return isClaimVisible(doc.data, ctx, scope) ? doc.data : undefined;
    },

    async queryClaims(ctx: RuntimeContext, input?: QueryClaimsInput): Promise<readonly MemoryClaimRecord[]> {
      await sweepIfDue(ctx);
      const scope = await resolveScope(rt, ctx);
      if (scope?.revoked === true) return [];
      const store = handles.storeFor(ctx);
      const nowMs = ctx.nowMs();
      const limit = input?.limit ?? 50;
      if (limit <= 0) return [];

      const kindsSet = input?.kinds ? new Set(input.kinds) : undefined;
      const statusSet = input?.statuses ? new Set(input.statuses) : undefined;

      const matches = (c: MemoryClaimRecord): boolean =>
        (!kindsSet || kindsSet.has(c.kind)) &&
        (!statusSet || statusSet.has(c.status)) &&
        (input?.sourceId === undefined || c.sourceId === input.sourceId) &&
        !isSweptOut(c, nowMs, rt.decayHalfLifeDays, rt.minDecayConfidence) &&
        isClaimVisible(c, ctx, scope);

      if (input?.query && input.query.trim().length > 0) {
        // search-index@1 cannot filter by status or kind, so filtered-out hits are made up for by asking
        // again for more (four times as many each time) until `limit` match or the hits run out.
        const index = handles.requirePort<SearchIndexKitPort>(SEARCH_INDEX_PORT);
        const loaded = new Map<string, MemoryClaimRecord | undefined>();
        for (let want = Math.min(Math.max(limit * 2, 20), MAX_QUERY_HITS); ; want = Math.min(want * 4, MAX_QUERY_HITS)) {
          const hits = await index.search(ctx, {
            tenantId: ctx.tenantId,
            query: input.query,
            kinds: [INDEX_KIND_MEMORY_CLAIM],
            ...(input.sourceId !== undefined ? { sourceIds: [input.sourceId] } : {}),
            limit: want,
            scope,
          });
          const out: MemoryClaimRecord[] = [];
          for (const h of hits) {
            const cId = typeof h.metadata?.claimId === 'string' ? h.metadata.claimId : h.id.replace(/^mem:/, '');
            if (!loaded.has(cId)) loaded.set(cId, (await store.get<MemoryClaimRecord>(CLAIMS_COLLECTION, cId))?.data);
            const claim = loaded.get(cId);
            if (claim && matches(claim) && !out.some((c) => c.id === claim.id)) out.push(claim);
            if (out.length >= limit) return out;
          }
          if (hits.length < want || want >= MAX_QUERY_HITS) return out;
        }
      }

      // No query: page through the narrowest store index, in id order, until `limit` match.
      const filter =
        input?.sourceId !== undefined
          ? { index: 'by_source', values: [input.sourceId] }
          : input?.statuses?.length === 1
            ? { index: 'by_status', values: [input.statuses[0]!] }
            : input?.kinds?.length === 1
              ? { index: 'by_kind', values: [input.kinds[0]!] }
              : { index: 'by_tenant', values: [ctx.tenantId] };
      const pageSize = Math.max(limit * 2, 50);
      const out: MemoryClaimRecord[] = [];
      for (let afterId: string | undefined; ; ) {
        const page = await store.query<MemoryClaimRecord>(CLAIMS_COLLECTION, {
          ...filter,
          ...(afterId !== undefined ? { afterId } : {}),
          limit: pageSize,
        });
        for (const d of page) {
          if (matches(d.data)) out.push(d.data);
          if (out.length >= limit) return out;
        }
        if (page.length < pageSize) return out;
        afterId = page[page.length - 1]!.id;
      }
    },

    async exportAuditMarkdown(ctx: RuntimeContext): Promise<string> {
      const docs = await handles.storeFor(ctx).query<MemoryClaimRecord>(CLAIMS_COLLECTION, {
        index: 'by_tenant',
        values: [ctx.tenantId],
      });
      const scope = await resolveScope(rt, ctx);
      const claims = docs.map((d) => d.data).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      const lines: string[] = [`# Memory Audit Mirror (${ctx.tenantId})`, ''];
      for (const c of claims) {
        // contract review #4: every claim is listed, but only what the reader may read is shown;
        // another actor's private claim or a scope-restricted one keeps its title, content and
        // source withheld, as invalidateClaim already does.
        if (!isClaimVisible(c, ctx, scope)) {
          lines.push(`- [${c.status}] (${c.kind}) \`${c.id}\`: ${WITHHELD_TEXT}`);
          continue;
        }
        const rendered = renderClaimText(c).replace(/\s+/g, ' ').trim();
        lines.push(`- [${c.status}] (${c.kind}) \`${c.id}\`: ${rendered} _(source: ${c.source})_`);
      }
      return lines.join('\n');
    },

    decaySweep: (ctx: RuntimeContext) => sweep(ctx),

    async flagContradictions(ctx: RuntimeContext, claimId: string, contradictsClaimIds: readonly string[]) {
      const store = handles.storeFor(ctx);
      const existing = await store.get<MemoryClaimRecord>(CLAIMS_COLLECTION, claimId);
      if (!existing || !isClaimVisible(existing.data, ctx, await resolveScope(rt, ctx))) {
        throw claimNotFound(claimId);
      }
      if (existing.data.status !== 'candidate') {
        return existing.data;
      }
      const merged = [
        ...new Set([
          ...(existing.data.contradictsClaimIds ?? []),
          ...contradictsClaimIds.map((id) => id.trim()).filter((id) => id.length > 0 && id !== claimId),
        ]),
      ].sort();
      const now = ctx.nowIso();
      const updated: MemoryClaimRecord = {
        ...existing.data,
        ...(merged.length > 0 ? { contradictsClaimIds: merged } : {}),
        updatedAt: now,
      };
      await store.commit({
        writes: [
          {
            kind: 'put',
            collection: CLAIMS_COLLECTION,
            id: claimId,
            data: updated as unknown as Record<string, unknown>,
            expectedVersion: existing.version,
          },
        ],
        events: [
          {
            type: EVENT_MEMORY_CHANGED,
            source: MEMORY_KIT.id,
            traceId: ctx.traceId,
            payload: {
              claimId,
              action: 'updated',
              ...(updated.sourceId !== undefined ? { sourceId: updated.sourceId } : {}),
              kind: updated.kind,
            } satisfies MemoryChangedPayload,
          },
        ],
      });
      await upsertInIndex(rt, ctx, updated);
      return updated;
    },
  };
  return port;
}
