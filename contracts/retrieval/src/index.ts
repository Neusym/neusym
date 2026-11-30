import assert from 'node:assert/strict';
import type {
  CompositionDiagnostic,
  CompositionRule,
  ExtensionPointContract,
  PortContract,
  RuntimeContext,
} from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const RETRIEVAL_PORT = 'retrieval@1' as const;
export const POINT_RETRIEVAL_SEARCH = 'retrieval.search' as const;

const SCOPES_PORT = 'scopes@1';
const SEARCH_INDEX_PORT = 'search-index@1';
const SCOPE_FILTER_CAP = 'scope-filter';
const EVENT_SCOPE_REVOKED = 'scope.revoked';

/**
 * Z11 — Retrieval requires scopes@1, a scope-filtering search-index@1 driver, and a scope.revoked listener.
 */
export const Z11_RETRIEVAL_REQUIRES_SCOPE_AND_INDEX: CompositionRule = {
  id: 'Z11',
  description:
    'A workspace binding retrieval@1 must bind scopes@1 and an search-index@1 driver with "scope-filter", and its provider must listen to scope.revoked (and source.changed / derived.invalidated / memory.changed when ingestion@1 / lineage@1 / memory@1 are bound).',
  check(plan) {
    const provider = plan.portProviders.get(RETRIEVAL_PORT);
    if (!provider) return [];
    const diags: CompositionDiagnostic[] = [];

    if (!plan.portProviders.has(SCOPES_PORT)) {
      diags.push({
        rule: 'Z11',
        severity: 'error',
        subject: provider,
        message: `${RETRIEVAL_PORT} provider "${provider}" requires "${SCOPES_PORT}" in the workspace (Z11).`,
      });
    }

    if (!plan.portProviders.has(SEARCH_INDEX_PORT)) {
      diags.push({
        rule: 'Z11',
        severity: 'error',
        subject: provider,
        message: `${RETRIEVAL_PORT} provider "${provider}" requires "${SEARCH_INDEX_PORT}" with capability "${SCOPE_FILTER_CAP}" (Z11).`,
      });
    } else if (!plan.portCapabilities.get(SEARCH_INDEX_PORT)?.has(SCOPE_FILTER_CAP)) {
      diags.push({
        rule: 'Z11',
        severity: 'error',
        subject: provider,
        message: `${RETRIEVAL_PORT} requires bound "${SEARCH_INDEX_PORT}" driver to advertise "${SCOPE_FILTER_CAP}" (Z11).`,
      });
    }

    const retrievalKit = plan.kits.find((k) => k.provides.includes(RETRIEVAL_PORT));
    if (retrievalKit) {
      // review #19: every event that can make a cached hit stale must reach the cache: a revoked
      // scope always, a changed source when ingestion@1 is bound, an invalidated derivation when
      // lineage@1 is bound.
      const required: [string, string, string | undefined][] = [
        [EVENT_SCOPE_REVOKED, 'revoked access purges cached hits', undefined],
        ['source.changed', 'changed or deleted sources purge cached hits', 'ingestion@1'],
        ['derived.invalidated', 'invalidated derivations purge cached hits', 'lineage@1'],
        // contract review #16: a verified, invalidated or replaced memory claim must leave the cache.
        ['memory.changed', 'changed or invalidated memory claims purge cached hits', 'memory@1'],
      ];
      // A wildcard listener hears every event (contract review #16: it was refused three times).
      const listensToAll = retrievalKit.events.listens.includes('*');
      for (const [event, why, whenBound] of required) {
        if (whenBound !== undefined && !plan.portProviders.has(whenBound)) continue;
        if (listensToAll || retrievalKit.events.listens.includes(event)) continue;
        diags.push({
          rule: 'Z11',
          severity: 'error',
          subject: retrievalKit.id,
          message: `Kit "${retrievalKit.id}" providing ${RETRIEVAL_PORT} must listen to "${event}" so ${why} (Z11).`,
        });
      }
    }

    return diags;
  },
};

/**
 * Z12 — Every kit contributing a collector to `retrieval.search` must declare `scopes@1`
 * in `requires`, ensuring every retriever enforces caller scope visibility before returning results.
 */
export const Z12_RETRIEVERS_REQUIRE_SCOPES: CompositionRule = {
  id: 'Z12',
  description:
    'Every kit contributing a collector to retrieval.search must require scopes@1 (and a scope-filter search-index@1 if using search-index@1).',
  check(plan) {
    const diags: CompositionDiagnostic[] = [];
    for (const kit of plan.kits) {
      const contributesSearch = kit.contributes.some(
        (c) => c.point === POINT_RETRIEVAL_SEARCH && c.kind === 'collect'
      );
      if (!contributesSearch) continue;
      if (!kit.requires.includes(SCOPES_PORT)) {
        diags.push({
          rule: 'Z12',
          severity: 'error',
          subject: kit.id,
          message: `Kit "${kit.id}" contributes to ${POINT_RETRIEVAL_SEARCH} and must require "${SCOPES_PORT}" (Z12).`,
        });
      }
      if (
        (kit.requires.includes(SEARCH_INDEX_PORT) || kit.optional.includes(SEARCH_INDEX_PORT)) &&
        plan.portProviders.has(SEARCH_INDEX_PORT) &&
        !plan.portCapabilities.get(SEARCH_INDEX_PORT)?.has(SCOPE_FILTER_CAP)
      ) {
        diags.push({
          rule: 'Z12',
          severity: 'error',
          subject: kit.id,
          message: `Retriever kit "${kit.id}" uses "${SEARCH_INDEX_PORT}" which must advertise "${SCOPE_FILTER_CAP}" (Z12).`,
        });
      }
    }
    return diags;
  },
};

export const CONTRACT_RULES: readonly CompositionRule[] = [
  Z11_RETRIEVAL_REQUIRES_SCOPE_AND_INDEX,
  Z12_RETRIEVERS_REQUIRE_SCOPES,
];

export const RETRIEVAL_CONTRACT: PortContract = {
  port: RETRIEVAL_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  rules: CONTRACT_RULES,
  description: contractJson.description,
};

export const RETRIEVAL_POINTS: readonly ExtensionPointContract[] =
  contractJson.points as readonly ExtensionPointContract[];

export interface RetrievalSearchInput {
  readonly query: string;
  /** The most hits returned: the highest scoring ones. */
  readonly limit?: number;
  /** When set, only hits of these kinds. */
  readonly kinds?: readonly string[];
  /** When set, only hits from these sources; a hit with no `sourceId` is left out. */
  readonly sourceIds?: readonly string[];
  /** Searches afresh instead of serving a cached result (`fromCache` is then false). */
  readonly bypassCache?: boolean;
}

export interface RetrievalHit {
  readonly id: string;
  readonly tenantId: string;
  readonly source: string;
  readonly kind: string;
  readonly sourceId?: string;
  readonly title?: string;
  readonly content: string;
  readonly score: number;
  readonly allowedScopes?: readonly string[];
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface RetrievalSearchResult {
  readonly hits: readonly RetrievalHit[];
  readonly fromCache: boolean;
  readonly revoked: boolean;
}

export interface RetrievalCacheStats {
  readonly entries: number;
  readonly hits: number;
  readonly misses: number;
  readonly invalidations: number;
}

export interface RetrievalPort {
  /**
   * The hits of the caller's tenant that its scopes admit, highest score first. The same search over
   * unchanged documents returns the same hits in the same order, cached or not. How documents are
   * scored is the provider's: a keyword and an embedding retriever may rank them differently.
   */
  search(ctx: RuntimeContext, input: RetrievalSearchInput): Promise<RetrievalSearchResult>;
  invalidateCache(
    ctx: RuntimeContext,
    filter?: { readonly sourceId?: string; readonly actorId?: string; readonly scopeId?: string }
  ): Promise<number>;
  getCacheStats(ctx: RuntimeContext): Promise<RetrievalCacheStats>;
}

/** A document a contract case makes searchable through `RetrievalContractFixture.seed`. */
export interface RetrievalContractDocument {
  readonly id: string;
  readonly kind: string;
  readonly text: string;
  readonly sourceId?: string;
  /** When non-empty, only an actor with an active grant of one of these scopes may see it. */
  readonly allowedScopes?: readonly string[];
}

export interface RetrievalContractFixture {
  retrieval: RetrievalPort;
  /** A context with no actor in the fixture's tenant; it sees only unrestricted documents. */
  ctx: RuntimeContext;
  /**
   * Indexes `docs` in `tenantId` where the provider's retrievers find them, each returned as a hit
   * with the document's `id`. Every tenant starts with no documents.
   */
  seed(tenantId: string, docs: readonly RetrievalContractDocument[]): Promise<void>;
  /** The scope the cases restrict documents to. */
  scopeId: string;
  /** An actor in `ctx`'s tenant whose only grant is an active grant of `scopeId`. */
  grantedCtx: RuntimeContext;
  /** An actor in `ctx`'s tenant with an active grant of another scope, never of `scopeId`. */
  ungrantedCtx: RuntimeContext;
  /**
   * Revokes `grantedCtx`'s grant of `scopeId` at scopes@1 without delivering scope.revoked, so the
   * cases see that retrieval fails closed on the next search, not only once the event arrives.
   */
  revokeGrant(): Promise<void>;
  /** A context with no actor in a tenant other than `ctx`'s. */
  otherTenantCtx: RuntimeContext;
  cleanup?: () => Promise<void> | void;
}

export type RetrievalContractFixtureBuilder = () =>
  | Promise<RetrievalContractFixture>
  | RetrievalContractFixture;

export interface RetrievalContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildRetrievalContractCases(
  createFixture: RetrievalContractFixtureBuilder
): readonly RetrievalContractCase[] {
  const withFixture = async (body: (f: RetrievalContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.cleanup?.();
    }
  };

  const hitIds = (result: RetrievalSearchResult): string[] => result.hits.map((h) => h.id);

  return [
    {
      name: 'searches through retrieval.search, serves subsequent cache hits, and clears entries on invalidateCache',
      run: () =>
        withFixture(async ({ retrieval, ctx, seed }) => {
          await seed(ctx.tenantId, [
            { id: 'doc-canary', kind: 'chunk', sourceId: 'src-canary', text: 'canary deployment guide' },
          ]);
          const first = await retrieval.search(ctx, { query: 'canary deployment' });
          assert.equal(first.revoked, false);
          assert.equal(first.fromCache, false);
          // Without this, a provider that never returns anything passes.
          assert.ok(hitIds(first).includes('doc-canary'));

          const second = await retrieval.search(ctx, { query: 'canary deployment' });
          assert.equal(second.fromCache, true);
          assert.deepEqual(second.hits, first.hits);

          const stats = await retrieval.getCacheStats(ctx);
          assert.equal(stats.hits, 1);
          assert.equal(stats.misses, 1);

          await retrieval.invalidateCache(ctx);
          const afterInv = await retrieval.search(ctx, { query: 'canary deployment' });
          assert.equal(afterInv.fromCache, false);
        }),
    },
    {
      name: 'review #15: a scope-limited document reaches only actors with an active grant of its scope',
      run: () =>
        withFixture(async ({ retrieval, ctx, seed, scopeId, grantedCtx, ungrantedCtx }) => {
          await seed(ctx.tenantId, [
            { id: 'doc-scoped', kind: 'chunk', text: 'failover drill runbook for payments', allowedScopes: [scopeId] },
            { id: 'doc-open', kind: 'chunk', text: 'failover drill overview' },
          ]);

          // The granted actor searches first, so a cache shared across actors or scope sets would
          // hand the restricted hit to the searches after it.
          const granted = await retrieval.search(grantedCtx, { query: 'failover drill' });
          assert.equal(granted.revoked, false);
          assert.ok(hitIds(granted).includes('doc-scoped'), 'the granted actor sees the scoped document');
          assert.ok(hitIds(granted).includes('doc-open'));

          // Holding some other scope is not enough, and the unrestricted document still shows, so
          // the filter is the document's scope rather than a blanket refusal.
          const ungranted = await retrieval.search(ungrantedCtx, { query: 'failover drill' });
          assert.equal(ungranted.revoked, false);
          assert.ok(!hitIds(ungranted).includes('doc-scoped'), 'an actor without the scope never sees it');
          assert.ok(hitIds(ungranted).includes('doc-open'));

          // No actor means no grants: a system context reads only unrestricted documents.
          const system = await retrieval.search(ctx, { query: 'failover drill' });
          assert.ok(!hitIds(system).includes('doc-scoped'), 'a context with no actor never sees it');
          assert.ok(hitIds(system).includes('doc-open'));
        }),
    },
    {
      name: 'review #15: an actor whose grants are all revoked gets nothing, not even cached or unrestricted hits',
      run: () =>
        withFixture(async ({ retrieval, ctx, seed, scopeId, grantedCtx, revokeGrant }) => {
          await seed(ctx.tenantId, [
            { id: 'doc-scoped', kind: 'chunk', text: 'incident escalation roster', allowedScopes: [scopeId] },
            { id: 'doc-open', kind: 'chunk', text: 'incident escalation policy' },
          ]);
          const before = await retrieval.search(grantedCtx, { query: 'incident escalation' });
          assert.ok(hitIds(before).includes('doc-scoped'));

          // The same query again must not be served from the entry cached before the revocation,
          // and a revoked actor fails closed: unrestricted documents are withheld as well.
          await revokeGrant();
          const after = await retrieval.search(grantedCtx, { query: 'incident escalation' });
          assert.equal(after.revoked, true);
          assert.deepEqual(after.hits, []);
        }),
    },
    {
      name: "review #15: another tenant never sees a tenant's documents, searched or cached",
      run: () =>
        withFixture(async ({ retrieval, ctx, seed, otherTenantCtx }) => {
          await seed(ctx.tenantId, [
            { id: 'doc-own', kind: 'chunk', text: 'quarterly revenue forecast' },
            { id: 'doc-own-only', kind: 'chunk', text: 'merger negotiation memo' },
            { id: 'doc-same', kind: 'chunk', text: 'board meeting notes of tenant one' },
          ]);
          await seed(otherTenantCtx.tenantId, [
            { id: 'doc-other', kind: 'chunk', text: 'quarterly revenue forecast' },
            { id: 'doc-same', kind: 'chunk', text: 'board meeting notes of tenant two' },
          ]);
          // Which of a tenant's documents a query also returns is the provider's ranking; that no
          // other tenant's document is ever among them is the contract.
          const onlyTenant = (result: RetrievalSearchResult, tenantId: string, foreign: readonly string[]): void => {
            assert.ok(result.hits.every((h) => h.tenantId === tenantId));
            assert.ok(!hitIds(result).some((id) => foreign.includes(id)));
          };

          // The first tenant's result is cached before the other tenant runs the same query, so a
          // cache shared across tenants would serve it.
          const own = await retrieval.search(ctx, { query: 'quarterly revenue forecast' });
          assert.ok(hitIds(own).includes('doc-own'));
          onlyTenant(own, ctx.tenantId, ['doc-other']);
          const other = await retrieval.search(otherTenantCtx, { query: 'quarterly revenue forecast' });
          assert.ok(hitIds(other).includes('doc-other'));
          onlyTenant(other, otherTenantCtx.tenantId, ['doc-own', 'doc-own-only']);

          // One document id in both tenants names two documents: each tenant gets its own.
          const sameOwn = await retrieval.search(ctx, { query: 'board meeting notes' });
          assert.ok(hitIds(sameOwn).includes('doc-same'));
          assert.ok(!sameOwn.hits.some((h) => h.content.includes('tenant two')));
          const sameOther = await retrieval.search(otherTenantCtx, { query: 'board meeting notes' });
          assert.ok(hitIds(sameOther).includes('doc-same'));
          assert.ok(!sameOther.hits.some((h) => h.content.includes('tenant one')));
          onlyTenant(sameOther, otherTenantCtx.tenantId, ['doc-own', 'doc-own-only']);

          // A query only the first tenant's documents answer still finds none of them for the other.
          const onlyOwn = await retrieval.search(otherTenantCtx, { query: 'merger negotiation' });
          onlyTenant(onlyOwn, otherTenantCtx.tenantId, ['doc-own', 'doc-own-only']);
        }),
    },
    {
      name: 'returns at most limit hits, best first, only of the requested kinds and sources, and the same hits each time',
      run: () =>
        withFixture(async ({ retrieval, ctx, seed }) => {
          // Every document answers the query, so which ones come back is down to the input alone.
          await seed(ctx.tenantId, [
            { id: 'doc-a', kind: 'chunk', sourceId: 'src-1', text: 'rollout checklist for the api gateway' },
            { id: 'doc-b', kind: 'chunk', sourceId: 'src-2', text: 'rollout checklist for the billing service' },
            { id: 'doc-c', kind: 'note', sourceId: 'src-1', text: 'rollout checklist reminders' },
            { id: 'doc-d', kind: 'note', sourceId: 'src-3', text: 'rollout checklist owners' },
          ]);
          const query = 'rollout checklist';
          const sortedIds = (result: RetrievalSearchResult): string[] => hitIds(result).sort();

          const all = await retrieval.search(ctx, { query });
          assert.deepEqual(sortedIds(all), ['doc-a', 'doc-b', 'doc-c', 'doc-d']);
          for (let i = 1; i < all.hits.length; i++) {
            assert.ok(all.hits[i - 1]!.score >= all.hits[i]!.score, 'hits come highest score first');
          }

          // A limit keeps the best hits, whatever the ranking: none left out scores above one kept.
          const top = await retrieval.search(ctx, { query, limit: 2 });
          assert.equal(top.hits.length, 2);
          const kept = new Set(hitIds(top));
          const lowestKept = Math.min(...all.hits.filter((h) => kept.has(h.id)).map((h) => h.score));
          assert.ok(all.hits.filter((h) => !kept.has(h.id)).every((h) => h.score <= lowestKept));

          const notes = await retrieval.search(ctx, { query, kinds: ['note'] });
          assert.deepEqual(sortedIds(notes), ['doc-c', 'doc-d']);
          const fromSrc1 = await retrieval.search(ctx, { query, sourceIds: ['src-1'] });
          assert.deepEqual(sortedIds(fromSrc1), ['doc-a', 'doc-c']);
          const chunksOf = await retrieval.search(ctx, { query, kinds: ['chunk'], sourceIds: ['src-1', 'src-3'] });
          assert.deepEqual(sortedIds(chunksOf), ['doc-a']);

          // Searched afresh, the same search returns the same hits in the same order.
          const fresh = await retrieval.search(ctx, { query, bypassCache: true });
          assert.equal(fresh.fromCache, false);
          assert.deepEqual(hitIds(fresh), hitIds(all));
        }),
    },
  ];
}
