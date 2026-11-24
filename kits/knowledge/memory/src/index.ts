import { EXECUTOR_POINTS, type ContextBuildInput } from '@nsym/contract-executor';
import {
  INDEX_CONTRACT,
  INDEX_PORT,
  type IndexDocument,
  type IndexKitPort,
  type IndexScopeFilter,
} from '@nsym/contract-index';
import {
  EVENT_DERIVED_INVALIDATED,
  LINEAGE_EVENTS,
  type DerivedInvalidatedPayload,
} from '@nsym/contract-lineage';
import {
  EVENT_MEMORY_CHANGED,
  MEMORY_CLAIM_NOT_FOUND,
  MEMORY_CONTRACT,
  MEMORY_EVENTS,
  MEMORY_POINTS,
  MEMORY_PORT,
  memoryIndexDocId,
  POINT_MEMORY_ADMIT,
  type AdmitClaimInput,
  type AdmitClaimResult,
  type MemoryAdmitInput,
  type MemoryChangedPayload,
  type MemoryClaimRecord,
  type MemoryClaimStatus,
  type MemoryPort,
  type QueryClaimsInput,
} from '@nsym/contract-memory';
import {
  EVENT_SCOPE_REVOKED,
  SCOPES_CONTRACT,
  SCOPES_EVENTS,
  SCOPES_PORT,
  type ScopeRevokedPayload,
  type ScopesPort,
} from '@nsym/contract-scopes';
import {
  sha256Hex,
  stableJson,
  type ContextItem,
  type KitDefinition,
  type KitManifest,
  type RuntimeContext,
  type StoredDoc,
  type WriteOp,
} from '@nsym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const MEMORY_KIT: KitManifest = kitJson as KitManifest;

const CLAIMS_COLLECTION = 'memory_claims' as const;
const INDEX_KIND_MEMORY_CLAIM = 'memory_claim' as const;

const indexDocId = memoryIndexDocId;

function renderClaimText(claim: Pick<MemoryClaimRecord, 'title' | 'content' | 'kind'>): string {
  const parts: string[] = [];
  if (claim.title) parts.push(claim.title);
  if (typeof claim.content === 'string') {
    parts.push(claim.content);
  } else if (claim.content !== null && typeof claim.content === 'object') {
    parts.push(stableJson(claim.content));
  } else {
    parts.push(String(claim.content));
  }
  return parts.join('\n');
}

/** What the audit export shows in place of a claim the reader may not read. */
const WITHHELD_TEXT = '_(withheld: not readable by this context)_';

/**
 * Whether `ctx` may read `claim`. Fails closed: an actor-scoped claim is visible only to its owner,
 * so a context with no actor (a timer, a system task) never sees anyone's private claims.
 */
function isClaimVisible(
  claim: MemoryClaimRecord,
  ctx: RuntimeContext,
  scopeFilter: IndexScopeFilter | undefined
): boolean {
  if (scopeFilter?.revoked === true) return false;
  if (claim.scope === 'actor' && (!claim.actorId || claim.actorId !== ctx.actorId)) {
    return false;
  }
  const active = scopeFilter?.activeScopeIds ?? [];
  if (claim.allowedScopes && claim.allowedScopes.length > 0) {
    if (!claim.allowedScopes.some((s) => active.includes(s))) return false;
  }
  for (const group of claim.requiredScopeSets ?? []) {
    if (group.length > 0 && !group.some((s) => active.includes(s))) return false;
  }
  return true;
}

/** Thrown by `verifyClaim` and `invalidateClaim` for an unknown id, with a stable code callers can match. */
function claimNotFound(claimId: string): Error {
  return Object.assign(new Error(`Memory claim "${claimId}" was not found.`), {
    code: MEMORY_CLAIM_NOT_FOUND,
  });
}

/** Copies scope groups, dropping empty ones (an empty group restricts nothing). */
function normalizeScopeSets(
  sets: readonly (readonly string[])[] | undefined
): string[][] | undefined {
  const groups = (sets ?? []).filter((g) => g.length > 0).map((g) => [...g]);
  return groups.length > 0 ? groups : undefined;
}

/**
 * Why an admission may not replace the claim already stored under its id, if it may not. Only
 * the claim's owner may replace it, only while it is visible to them, and never once it is
 * invalidated (no revival) or verified (verified content changes only through a new claim).
 */
function replacementRefusal(
  existing: MemoryClaimRecord,
  ctx: RuntimeContext,
  scopeFilter: IndexScopeFilter | undefined
): { readonly code: string; readonly reason: string } | undefined {
  if (existing.actorId !== ctx.actorId || !isClaimVisible(existing, ctx, scopeFilter)) {
    return {
      code: 'CLAIM_ID_CONFLICT',
      reason: `Memory claim id "${existing.id}" is already in use.`,
    };
  }
  if (existing.status === 'invalidated') {
    return {
      code: 'CLAIM_INVALIDATED',
      reason: `Memory claim "${existing.id}" was invalidated and cannot be revived; admit a new claim instead.`,
    };
  }
  if (existing.status === 'verified') {
    return {
      code: 'CLAIM_VERIFIED',
      reason: `Memory claim "${existing.id}" is verified and cannot be replaced; invalidate it and admit a new claim.`,
    };
  }
  return undefined;
}

export const memoryKit: KitDefinition = {
  manifest: MEMORY_KIT,
  contracts: {
    ports: [MEMORY_CONTRACT, SCOPES_CONTRACT, INDEX_CONTRACT],
    points: [...EXECUTOR_POINTS, ...MEMORY_POINTS],
    events: [...MEMORY_EVENTS, ...SCOPES_EVENTS, ...LINEAGE_EVENTS],
  },
  create(handles, config) {
    const defaultClaimStatus = config.defaultClaimStatus as 'candidate' | 'verified';
    const maxContextClaims = config.maxContextClaims as number;
    const minRelevanceScore = config.minRelevanceScore as number;
    const includeCandidateClaimsInContext = config.includeCandidateClaimsInContext as boolean;

    const resolveScope = async (ctx: RuntimeContext): Promise<IndexScopeFilter | undefined> => {
      if (!ctx.actorId) return undefined;
      const scopes = handles.requirePort<ScopesPort>(SCOPES_PORT);
      const actorScopes = await scopes.listActorScopes(ctx, ctx.actorId);
      const activeScopeIds = actorScopes.filter((s) => !s.revoked).map((s) => s.id);
      if (actorScopes.length > 0 && activeScopeIds.length === 0) {
        return { actorId: ctx.actorId, activeScopeIds: [], revoked: true };
      }
      return { actorId: ctx.actorId, activeScopeIds, revoked: false };
    };

    const upsertInIndex = async (ctx: RuntimeContext, claim: MemoryClaimRecord): Promise<void> => {
      const index = handles.requirePort<IndexKitPort>(INDEX_PORT);
      if (claim.status === 'invalidated') {
        await index.delete(ctx, claim.tenantId, [indexDocId(claim.id)]);
        return;
      }
      const doc: IndexDocument = {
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

    const invalidateDocs = async (
      ctx: RuntimeContext,
      docs: readonly StoredDoc<MemoryClaimRecord>[],
      reason: string
    ): Promise<void> => {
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
      const index = handles.requirePort<IndexKitPort>(INDEX_PORT);
      await index.delete(
        ctx,
        ctx.tenantId,
        active.map((d) => indexDocId(d.id))
      );
    };

    const port: MemoryPort = {
      async admitClaim(ctx: RuntimeContext, input: AdmitClaimInput): Promise<AdmitClaimResult> {
        const scope = await resolveScope(ctx);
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

        await upsertInIndex(ctx, claim);
        return { admitted: true, claim };
      },

      async verifyClaim(ctx: RuntimeContext, claimId: string): Promise<MemoryClaimRecord> {
        const store = handles.storeFor(ctx);
        const existing = await store.get<MemoryClaimRecord>(CLAIMS_COLLECTION, claimId);
        // A claim the caller cannot read is one it cannot vouch for, and its existence stays hidden.
        if (!existing || !isClaimVisible(existing.data, ctx, await resolveScope(ctx))) {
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
        await upsertInIndex(ctx, updated);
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
        const visible = isClaimVisible(existing.data, ctx, await resolveScope(ctx));
        const withheld = (claim: MemoryClaimRecord): MemoryClaimRecord => {
          if (visible) return claim;
          const { title: _title, sourceId: _sourceId, recalledClaimIds: _r, derivedFromClaimIds: _d, ...rest } = claim;
          return { ...rest, content: null, source: 'withheld' };
        };
        if (existing.data.status === 'invalidated') return withheld(existing.data);
        await invalidateDocs(ctx, [existing], reason);
        return withheld((await store.get<MemoryClaimRecord>(CLAIMS_COLLECTION, claimId))!.data);
      },

      async getClaim(ctx: RuntimeContext, claimId: string): Promise<MemoryClaimRecord | undefined> {
        const scope = await resolveScope(ctx);
        const doc = await handles.storeFor(ctx).get<MemoryClaimRecord>(CLAIMS_COLLECTION, claimId);
        if (!doc) return undefined;
        return isClaimVisible(doc.data, ctx, scope) ? doc.data : undefined;
      },

      async queryClaims(ctx: RuntimeContext, input?: QueryClaimsInput): Promise<readonly MemoryClaimRecord[]> {
        const scope = await resolveScope(ctx);
        if (scope?.revoked === true) return [];
        const store = handles.storeFor(ctx);
        const limit = input?.limit ?? 50;
        if (limit <= 0) return [];

        const kindsSet = input?.kinds ? new Set(input.kinds) : undefined;
        const statusSet = input?.statuses ? new Set(input.statuses) : undefined;

        let candidates: MemoryClaimRecord[];
        if (input?.query && input.query.trim().length > 0) {
          const index = handles.requirePort<IndexKitPort>(INDEX_PORT);
          const hits = await index.search(ctx, {
            tenantId: ctx.tenantId,
            query: input.query,
            kinds: [INDEX_KIND_MEMORY_CLAIM],
            ...(input.sourceId !== undefined ? { sourceIds: [input.sourceId] } : {}),
            limit: Math.max(limit * 2, 20),
            scope,
          });
          candidates = [];
          for (const h of hits) {
            const cId = typeof h.metadata?.claimId === 'string' ? h.metadata.claimId : h.id.replace(/^mem:/, '');
            const doc = await store.get<MemoryClaimRecord>(CLAIMS_COLLECTION, cId);
            if (doc) candidates.push(doc.data);
          }
        } else {
          const docs = input?.sourceId
            ? await store.query<MemoryClaimRecord>(CLAIMS_COLLECTION, {
                index: 'by_source',
                values: [input.sourceId],
              })
            : await store.query<MemoryClaimRecord>(CLAIMS_COLLECTION, {
                index: 'by_tenant',
                values: [ctx.tenantId],
              });
          candidates = docs.map((d) => d.data);
        }

        return candidates
          .filter(
            (c) =>
              (!kindsSet || kindsSet.has(c.kind)) &&
              (!statusSet || statusSet.has(c.status)) &&
              (input?.sourceId === undefined || c.sourceId === input.sourceId) &&
              isClaimVisible(c, ctx, scope)
          )
          .slice(0, limit);
      },

      async exportAuditMarkdown(ctx: RuntimeContext): Promise<string> {
        const docs = await handles.storeFor(ctx).query<MemoryClaimRecord>(CLAIMS_COLLECTION, {
          index: 'by_tenant',
          values: [ctx.tenantId],
        });
        const scope = await resolveScope(ctx);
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
    };

    return {
      ports: {
        [MEMORY_PORT]: port,
      },
      collectors: {
        'memory-claims': async (
          ctx: RuntimeContext,
          input: ContextBuildInput
        ): Promise<readonly ContextItem[]> => {
          if (maxContextClaims <= 0) return [];
          const scope = await resolveScope(ctx);
          if (scope?.revoked === true) return [];

          const store = handles.storeFor(ctx);
          const ranked: { claim: MemoryClaimRecord; score: number }[] = [];

          if (input?.query && input.query.trim().length > 0) {
            const index = handles.requirePort<IndexKitPort>(INDEX_PORT);
            const hits = await index.search(ctx, {
              tenantId: ctx.tenantId,
              query: input.query,
              kinds: [INDEX_KIND_MEMORY_CLAIM],
              limit: Math.max(maxContextClaims * 3, 24),
              scope,
            });
            for (const hit of hits) {
              if (hit.score < minRelevanceScore) continue;
              const claimId =
                typeof hit.metadata?.claimId === 'string' ? hit.metadata.claimId : hit.id.replace(/^mem:/, '');
              const doc = await store.get<MemoryClaimRecord>(CLAIMS_COLLECTION, claimId);
              if (doc) ranked.push({ claim: doc.data, score: hit.score });
            }
          } else {
            const docs = await store.query<MemoryClaimRecord>(CLAIMS_COLLECTION, {
              index: 'by_tenant',
              values: [ctx.tenantId],
            });
            for (const doc of docs) {
              ranked.push({ claim: doc.data, score: doc.data.status === 'verified' ? 2 : 1 });
            }
          }

          // Stage 1: retrieval_gate (exclude invalidated, revoked scopes, disallowed candidates)
          const stage1 = ranked.filter(({ claim }) => {
            if (claim.status === 'invalidated') return false;
            if (claim.status === 'candidate' && !includeCandidateClaimsInContext) return false;
            return isClaimVisible(claim, ctx, scope);
          });

          // Stage 2: slot_gate (verified claims prioritized, deterministic score/id ordering, bounded slots)
          stage1.sort((a, b) => {
            const aVer = a.claim.status === 'verified' ? 1 : 0;
            const bVer = b.claim.status === 'verified' ? 1 : 0;
            if (bVer !== aVer) return bVer - aVer;
            if (b.score !== a.score) return b.score - a.score;
            return a.claim.id < b.claim.id ? -1 : a.claim.id > b.claim.id ? 1 : 0;
          });

          const selected = stage1.slice(0, maxContextClaims);
          return selected.map(
            ({ claim, score }): ContextItem => ({
              id: claim.id,
              source: `memory:${claim.status}`,
              tenantId: claim.tenantId,
              kind: `memory_${claim.kind}`,
              content: {
                claimId: claim.id,
                kind: claim.kind,
                status: claim.status,
                scope: claim.scope,
                ...(claim.sourceId !== undefined ? { sourceId: claim.sourceId } : {}),
                content: claim.content,
              },
              tainted: true,
              meta: {
                claimId: claim.id,
                claimKind: claim.kind,
                claimStatus: claim.status,
                candidateOnly: claim.status !== 'verified',
                relevanceScore: score,
                recalledClaimIds: [claim.id],
              },
            })
          );
        },
      },
      events: {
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

          await invalidateDocs(ctx, [...toInvalidate.values()], payload.reason ?? 'derived_invalidated');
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
          await invalidateDocs(ctx, matching, `scope_revoked:${payload.scopeId}`);
        },
      },
    };
  },
};

export function createMemoryKit(): KitDefinition {
  return memoryKit;
}

export default memoryKit;
