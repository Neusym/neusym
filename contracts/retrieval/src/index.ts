import assert from 'node:assert/strict';
import type {
  CompositionDiagnostic,
  CompositionRule,
  ExtensionPointContract,
  PortContract,
  RuntimeContext,
} from '@nsym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const RETRIEVAL_PORT = 'retrieval@1' as const;
export const POINT_RETRIEVAL_SEARCH = 'retrieval.search' as const;

const SCOPES_PORT = 'scopes@1';
const INDEX_PORT = 'index@1';
const SCOPE_FILTER_CAP = 'scope-filter';
const EVENT_SCOPE_REVOKED = 'scope.revoked';

/**
 * Z11 — Retrieval requires scopes@1, a scope-filtering index@1 engine, and a scope.revoked listener.
 */
export const Z11_RETRIEVAL_REQUIRES_SCOPE_AND_INDEX: CompositionRule = {
  id: 'Z11',
  description:
    'A workspace binding retrieval@1 must bind scopes@1 and an index@1 engine with "scope-filter", and its provider must listen to scope.revoked (and source.changed / derived.invalidated when ingestion@1 / lineage@1 are bound).',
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

    if (!plan.portProviders.has(INDEX_PORT)) {
      diags.push({
        rule: 'Z11',
        severity: 'error',
        subject: provider,
        message: `${RETRIEVAL_PORT} provider "${provider}" requires "${INDEX_PORT}" with capability "${SCOPE_FILTER_CAP}" (Z11).`,
      });
    } else if (!plan.portCapabilities.get(INDEX_PORT)?.has(SCOPE_FILTER_CAP)) {
      diags.push({
        rule: 'Z11',
        severity: 'error',
        subject: provider,
        message: `${RETRIEVAL_PORT} requires bound "${INDEX_PORT}" engine to advertise "${SCOPE_FILTER_CAP}" (Z11).`,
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
      ];
      for (const [event, why, whenBound] of required) {
        if (whenBound !== undefined && !plan.portProviders.has(whenBound)) continue;
        if (retrievalKit.events.listens.includes(event)) continue;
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
    'Every kit contributing a collector to retrieval.search must require scopes@1 (and a scope-filter index@1 if using index@1).',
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
        (kit.requires.includes(INDEX_PORT) || kit.optional.includes(INDEX_PORT)) &&
        plan.portProviders.has(INDEX_PORT) &&
        !plan.portCapabilities.get(INDEX_PORT)?.has(SCOPE_FILTER_CAP)
      ) {
        diags.push({
          rule: 'Z12',
          severity: 'error',
          subject: kit.id,
          message: `Retriever kit "${kit.id}" uses "${INDEX_PORT}" which must advertise "${SCOPE_FILTER_CAP}" (Z12).`,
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
  readonly limit?: number;
  readonly kinds?: readonly string[];
  readonly sourceIds?: readonly string[];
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
  search(ctx: RuntimeContext, input: RetrievalSearchInput): Promise<RetrievalSearchResult>;
  invalidateCache(
    ctx: RuntimeContext,
    filter?: { readonly sourceId?: string; readonly actorId?: string; readonly scopeId?: string }
  ): Promise<number>;
  getCacheStats(ctx: RuntimeContext): Promise<RetrievalCacheStats>;
}

export interface RetrievalContractFixture {
  retrieval: RetrievalPort;
  ctx: RuntimeContext;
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

  return [
    {
      name: 'searches through retrieval.search, serves subsequent cache hits, and clears entries on invalidateCache',
      run: () =>
        withFixture(async ({ retrieval, ctx }) => {
          const first = await retrieval.search(ctx, { query: 'canary deployment' });
          assert.equal(first.revoked, false);
          assert.equal(first.fromCache, false);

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
  ];
}
