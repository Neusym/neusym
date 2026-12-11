import type { ContextBuildInput } from '@neusym/contract-executor';
import { SEARCH_INDEX_PORT, type SearchIndexKitPort } from '@neusym/contract-search-index';
import type { MemoryClaimRecord } from '@neusym/contract-memory';
import type { ContextItem, KitInstance, RuntimeContext } from '@neusym/sdk';
import { CLAIMS_COLLECTION, INDEX_KIND_MEMORY_CLAIM } from './constants.js';
import { isClaimVisible, isSweptOut } from './helpers.js';
import { resolveScope } from './indexing.js';
import type { MemoryRuntime } from './types.js';

export function createMemoryCollectors(rt: MemoryRuntime): NonNullable<KitInstance['collectors']> {
  const { handles, maxContextClaims, minRelevanceScore, includeCandidateClaimsInContext } = rt;
  return {
    'memory-claims': async (
      ctx: RuntimeContext,
      input: ContextBuildInput
    ): Promise<readonly ContextItem[]> => {
      if (maxContextClaims <= 0) return [];
      const scope = await resolveScope(rt, ctx);
      if (scope?.revoked === true) return [];

      const store = handles.storeFor(ctx);
      const ranked: { claim: MemoryClaimRecord; score: number }[] = [];

      if (input?.query && input.query.trim().length > 0) {
        const index = handles.requirePort<SearchIndexKitPort>(SEARCH_INDEX_PORT);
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

      const nowMs = ctx.nowMs();
      const halfLifeMs = rt.decayHalfLifeDays > 0 ? rt.decayHalfLifeDays * 86_400_000 : 30 * 86_400_000;

      // Stage 1: retrieval_gate (exclude invalidated, expired TTL candidates, revoked scopes, disallowed candidates)
      const stage1 = ranked.filter(({ claim }) => {
        if (claim.status === 'invalidated') return false;
        if (claim.status === 'candidate') {
          if (!includeCandidateClaimsInContext) return false;
          // Expired or decayed: what decaySweep drops, left out before a sweep has run.
          if (isSweptOut(claim, nowMs, rt.decayHalfLifeDays, rt.minDecayConfidence)) return false;
        }
        return isClaimVisible(claim, ctx, scope);
      });

      const slotScoreOf = (entry: { claim: MemoryClaimRecord; score: number }): number => {
        const { claim, score } = entry;
        const verPriority = claim.status === 'verified' ? 2 : 1;
        const relevance = Math.max(score, 0.001);
        const conf = Math.max(0.1, Math.min(1, claim.confidence ?? (claim.status === 'verified' ? 1 : 0.7)));
        const updatedMs = Date.parse(claim.updatedAt);
        const refMs = claim.lastRecalledAtMs ?? (Number.isFinite(updatedMs) ? updatedMs : nowMs);
        const ageMs = Math.max(0, nowMs - refMs);
        const recency = Math.pow(0.5, ageMs / halfLifeMs);
        const contradictionPenalty = (claim.contradictsClaimIds?.length ?? 0) > 0 && claim.status === 'candidate' ? 0.7 : 1;
        return verPriority * relevance * (0.5 * conf + 0.5 * recency) * contradictionPenalty;
      };

      // Stage 2: slot_gate (verified priority x relevance x recency/confidence, deterministic tie-breaker)
      stage1.sort((a, b) => {
        const aVer = a.claim.status === 'verified' ? 1 : 0;
        const bVer = b.claim.status === 'verified' ? 1 : 0;
        if (bVer !== aVer) return bVer - aVer;
        const aComposite = slotScoreOf(a);
        const bComposite = slotScoreOf(b);
        if (Math.abs(bComposite - aComposite) > 1e-12) return bComposite - aComposite;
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
            artifactKind: 'memory',
            artifactId: claim.id,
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
  };
}
