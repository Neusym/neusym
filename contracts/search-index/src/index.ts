import assert from 'node:assert/strict';
import type { DriverInstance, KitDriverPort, PortContract, RuntimeContext, TenantBinding } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const SEARCH_INDEX_PORT = 'search-index@1' as const;

export const SEARCH_INDEX_CONTRACT: PortContract = {
  port: SEARCH_INDEX_PORT,
  kind: 'driver',
  capabilities: contractJson.capabilities,
  members: contractJson.members,
  readMembers: contractJson.readMembers,
  tenantBinding: contractJson.tenantBinding as Readonly<Record<string, TenantBinding>>,
  description: contractJson.description,
};

export interface SearchIndexDocument {
  readonly id: string;
  readonly tenantId: string;
  readonly kind: string;
  readonly sourceId?: string;
  readonly title?: string;
  readonly text: string;
  /** Any matching scope grants access (when non-empty). */
  readonly allowedScopes?: readonly string[];
  /** Every non-empty group must share at least one scope with the caller (intersection semantics). */
  readonly requiredScopeSets?: readonly (readonly string[])[];
  /** Explicit actor allowlist (when non-empty). */
  readonly allowedActors?: readonly string[];
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly updatedAt?: string;
}

export interface SearchIndexScopeFilter {
  readonly actorId?: string;
  readonly activeScopeIds?: readonly string[];
  readonly revoked?: boolean;
}

/** What `resolveSearchIndexScopeFilter` reads from `scopes@1` (structural, so this contract needs no dependency on it). */
export interface ActorScopeSource {
  listActorScopes(
    ctx: RuntimeContext,
    actorId: string
  ): Promise<readonly { readonly id: string; readonly revoked: boolean }[]>;
}

/**
 * The scope filter for a read made by `ctx`, derived only from the scopes recorded for its actor.
 * `narrowTo` (a caller-supplied list, such as a tool argument) can only drop scopes from that set,
 * never add one: an actor with no recorded scopes, or a context with no actor, cannot claim scopes
 * by naming them. With no actor the result is `undefined`, which reads only unrestricted documents.
 */
export async function resolveSearchIndexScopeFilter(
  scopes: ActorScopeSource,
  ctx: RuntimeContext,
  narrowTo?: readonly string[]
): Promise<SearchIndexScopeFilter | undefined> {
  if (!ctx.actorId) return undefined;
  const actorScopes = await scopes.listActorScopes(ctx, ctx.actorId);
  const active = actorScopes.filter((s) => !s.revoked).map((s) => s.id);
  if (actorScopes.length > 0 && active.length === 0) {
    return { actorId: ctx.actorId, activeScopeIds: [], revoked: true };
  }
  const activeScopeIds =
    narrowTo !== undefined && narrowTo.length > 0
      ? active.filter((id) => narrowTo.includes(id))
      : active;
  return { actorId: ctx.actorId, activeScopeIds, revoked: false };
}

export interface SearchIndexQuery {
  readonly tenantId: string;
  readonly query: string;
  readonly limit?: number;
  readonly kinds?: readonly string[];
  readonly sourceIds?: readonly string[];
  readonly scope?: SearchIndexScopeFilter;
}

export interface SearchIndexHit {
  readonly id: string;
  readonly tenantId: string;
  readonly kind: string;
  readonly sourceId?: string;
  readonly title?: string;
  readonly text: string;
  readonly allowedScopes?: readonly string[];
  readonly requiredScopeSets?: readonly (readonly string[])[];
  readonly allowedActors?: readonly string[];
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly updatedAt?: string;
  readonly score: number;
}

export interface SearchIndexCountFilter {
  readonly kinds?: readonly string[];
  readonly sourceId?: string;
}

export interface SearchIndexDriver extends DriverInstance {
  upsert(docs: readonly SearchIndexDocument[]): Promise<number> | number;
  delete(tenantId: string, ids: readonly string[]): Promise<number> | number;
  deleteBySource(tenantId: string, sourceId: string): Promise<number> | number;
  get(tenantId: string, id: string): Promise<SearchIndexDocument | undefined> | SearchIndexDocument | undefined;
  search(query: SearchIndexQuery): Promise<readonly SearchIndexHit[]> | readonly SearchIndexHit[];
  count(tenantId: string, filter?: SearchIndexCountFilter): Promise<number> | number;
}

/**
 * `search-index@1` as kits get it (review #2): every member takes the caller's context first, and the
 * kernel refuses a call whose tenant id (positional, `search`'s `tenantId`, or any upserted
 * document's `tenantId`) is not the context's. The host keeps the raw `SearchIndexDriver`.
 */
export type SearchIndexKitPort = KitDriverPort<SearchIndexDriver>;

const TOKEN_RE = /[\p{L}\p{N}]+/gu;
const BM25_K1 = 1.2;
const BM25_B = 0.75;
const TITLE_TERM_WEIGHT = 2;

/** Deterministic Unicode word tokenizer used across in-memory and local SQLite FTS drivers. */
export function tokenizeSearchIndexText(text: string): string[] {
  if (typeof text !== 'string' || text.length === 0) return [];
  return text.toLowerCase().match(TOKEN_RE) ?? [];
}

/**
 * Checks whether a document is visible under the caller's scope filter.
 * Fails closed on `revoked: true` and on any missing actor or scope requirement.
 */
export function isDocumentVisibleToScope(
  doc: Pick<SearchIndexDocument, 'allowedActors' | 'allowedScopes' | 'requiredScopeSets'>,
  scope: SearchIndexScopeFilter | undefined
): boolean {
  if (scope?.revoked === true) return false;

  if (doc.allowedActors && doc.allowedActors.length > 0) {
    if (!scope?.actorId || !doc.allowedActors.includes(scope.actorId)) return false;
  }

  const activeSet = new Set(scope?.activeScopeIds ?? []);
  if (doc.allowedScopes && doc.allowedScopes.length > 0) {
    if (!doc.allowedScopes.some((s) => activeSet.has(s))) return false;
  }

  if (doc.requiredScopeSets && doc.requiredScopeSets.length > 0) {
    for (const group of doc.requiredScopeSets) {
      if (group.length > 0 && !group.some((s) => activeSet.has(s))) return false;
    }
  }

  return true;
}

/** Computes weighted term frequencies and document length (title terms receive weight 2). */
export function buildWeightedTermFrequencies(title: string | undefined, text: string): {
  readonly termFreqs: ReadonlyMap<string, number>;
  readonly docLength: number;
} {
  const titleTokens = tokenizeSearchIndexText(title ?? '');
  const bodyTokens = tokenizeSearchIndexText(text);
  const counts = new Map<string, number>();

  for (const t of titleTokens) {
    counts.set(t, (counts.get(t) ?? 0) + TITLE_TERM_WEIGHT);
  }
  for (const t of bodyTokens) {
    counts.set(t, (counts.get(t) ?? 0) + 1);
  }

  return {
    termFreqs: counts,
    docLength: titleTokens.length * TITLE_TERM_WEIGHT + bodyTokens.length,
  };
}

/** Deterministic BM25 score across unique query terms (Lucene positive IDF variant). */
export function computeBm25Score(params: {
  readonly queryTerms: readonly string[];
  readonly docTermFreqs: ReadonlyMap<string, number>;
  readonly docLength: number;
  readonly docCount: number;
  readonly avgDocLength: number;
  readonly termDocFreqs: ReadonlyMap<string, number>;
}): number {
  const { queryTerms, docTermFreqs, docLength, docCount, avgDocLength, termDocFreqs } = params;
  if (docCount <= 0 || queryTerms.length === 0) return 0;
  const safeAvgDl = Math.max(1, avgDocLength);
  const norm = 1 - BM25_B + BM25_B * (Math.max(0, docLength) / safeAvgDl);
  let score = 0;

  for (const term of queryTerms) {
    const tf = docTermFreqs.get(term) ?? 0;
    if (tf <= 0) continue;
    const df = Math.max(1, termDocFreqs.get(term) ?? 1);
    const idf = Math.log(1 + (docCount - df + 0.5) / (df + 0.5));
    score += idf * ((tf * (BM25_K1 + 1)) / (tf + BM25_K1 * norm));
  }
  return score;
}

/** Validates required document fields and clones mutable nested arrays/objects defensively. */
export function normalizeSearchIndexDocument(doc: SearchIndexDocument): SearchIndexDocument {
  if (!doc || typeof doc.id !== 'string' || doc.id.trim().length === 0) {
    throw new Error('SearchIndexDocument.id must be a non-empty string.');
  }
  if (typeof doc.tenantId !== 'string' || doc.tenantId.trim().length === 0) {
    throw new Error(`SearchIndexDocument "${doc.id}" requires a non-empty tenantId.`);
  }
  if (typeof doc.kind !== 'string' || doc.kind.trim().length === 0) {
    throw new Error(`SearchIndexDocument "${doc.id}" requires a non-empty kind.`);
  }
  return {
    id: doc.id,
    tenantId: doc.tenantId,
    kind: doc.kind,
    ...(doc.sourceId !== undefined ? { sourceId: doc.sourceId } : {}),
    ...(doc.title !== undefined ? { title: doc.title } : {}),
    text: typeof doc.text === 'string' ? doc.text : '',
    ...(doc.allowedScopes !== undefined ? { allowedScopes: [...doc.allowedScopes] } : {}),
    ...(doc.requiredScopeSets !== undefined
      ? { requiredScopeSets: doc.requiredScopeSets.map((g) => [...g]) }
      : {}),
    ...(doc.allowedActors !== undefined ? { allowedActors: [...doc.allowedActors] } : {}),
    ...(doc.metadata !== undefined ? { metadata: structuredClone(doc.metadata) } : {}),
    ...(doc.updatedAt !== undefined ? { updatedAt: doc.updatedAt } : {}),
  };
}

export interface SearchIndexContractFixture {
  index: SearchIndexDriver;
  cleanup?: () => Promise<void> | void;
}

export type SearchIndexContractFixtureBuilder = () => Promise<SearchIndexContractFixture> | SearchIndexContractFixture;

export interface SearchIndexContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildSearchIndexContractCases(
  createFixture: SearchIndexContractFixtureBuilder
): readonly SearchIndexContractCase[] {
  const withFixture = async (body: (f: SearchIndexContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.cleanup?.();
    }
  };

  return [
    {
      name: 'upserts, updates, counts, ranks with BM25, and isolates tenants',
      run: () =>
        withFixture(async ({ index }) => {
          const upserted = await index.upsert([
            {
              id: 'doc-1',
              tenantId: 'tenant-a',
              kind: 'chunk',
              sourceId: 'src-1',
              title: 'Quarterly Revenue Guidance',
              text: 'Revenue increased 18 percent across enterprise accounts.',
            },
            {
              id: 'doc-2',
              tenantId: 'tenant-a',
              kind: 'chunk',
              sourceId: 'src-1',
              title: 'Runbook',
              text: 'Enterprise deployment checklist and revenue notes.',
            },
            {
              id: 'doc-foreign',
              tenantId: 'tenant-b',
              kind: 'chunk',
              sourceId: 'src-1',
              title: 'Secret Revenue Plan',
              text: 'Tenant B confidential revenue guidance.',
            },
          ]);
          assert.equal(upserted, 3);
          assert.equal(await index.count('tenant-a'), 2);
          assert.equal(await index.count('tenant-b'), 1);

          const hitsA = await index.search({ tenantId: 'tenant-a', query: 'revenue guidance' });
          assert.equal(hitsA.length, 2);
          assert.equal(hitsA[0]!.id, 'doc-1');
          assert.ok(hitsA.every((h) => h.tenantId === 'tenant-a'));
          assert.ok(hitsA[0]!.score > hitsA[1]!.score);

          // Update doc-1 in place so old terms are replaced and new terms become searchable
          await index.upsert([
            {
              id: 'doc-1',
              tenantId: 'tenant-a',
              kind: 'chunk',
              sourceId: 'src-1',
              title: 'Updated Incident Runbook',
              text: 'Latency mitigation procedure after failover.',
            },
          ]);
          assert.equal(await index.count('tenant-a'), 2);
          const staleSearch = await index.search({ tenantId: 'tenant-a', query: 'guidance' });
          assert.equal(staleSearch.length, 0);
          const freshSearch = await index.search({ tenantId: 'tenant-a', query: 'latency mitigation' });
          assert.deepEqual(
            freshSearch.map((h) => h.id),
            ['doc-1']
          );
        }),
    },
    {
      name: 'deletes by id and by sourceId without affecting other tenants or sources',
      run: () =>
        withFixture(async ({ index }) => {
          await index.upsert([
            { id: 'a1', tenantId: 'tenant-a', kind: 'chunk', sourceId: 'src-1', text: 'alpha policy note' },
            { id: 'a2', tenantId: 'tenant-a', kind: 'chunk', sourceId: 'src-1', text: 'alpha deployment note' },
            { id: 'a3', tenantId: 'tenant-a', kind: 'memory_claim', sourceId: 'src-2', text: 'alpha billing note' },
            { id: 'b1', tenantId: 'tenant-b', kind: 'chunk', sourceId: 'src-1', text: 'alpha tenant-b note' },
          ]);

          assert.equal(await index.delete('tenant-a', ['a2']), 1);
          assert.equal(await index.get('tenant-a', 'a2'), undefined);
          assert.equal(await index.count('tenant-a'), 2);

          assert.equal(await index.deleteBySource('tenant-a', 'src-1'), 1);
          assert.equal(await index.count('tenant-a'), 1);
          assert.equal(await index.count('tenant-a', { kinds: ['chunk'] }), 0);
          assert.equal(await index.count('tenant-a', { kinds: ['memory_claim'] }), 1);
          assert.equal(await index.count('tenant-b'), 1);

          const remaining = await index.search({ tenantId: 'tenant-a', query: 'alpha' });
          assert.deepEqual(
            remaining.map((h) => h.id),
            ['a3']
          );
        }),
    },
    {
      name: 'scores from the documents the caller can see, so hidden documents never shift a score (review #41)',
      run: () =>
        withFixture(async ({ index }) => {
          const reader: SearchIndexScopeFilter = { actorId: 'reader', activeScopeIds: [], revoked: false };
          await index.upsert([
            { id: 'pub-1', tenantId: 'tenant-a', kind: 'chunk', text: 'merger timeline for the quarter' },
            { id: 'pub-2', tenantId: 'tenant-a', kind: 'chunk', text: 'office move schedule' },
          ]);
          const before = await index.search({ tenantId: 'tenant-a', query: 'merger', scope: reader });
          assert.equal(before.length, 1);

          // A document the reader cannot see, full of the query term, must not change the reader's score.
          await index.upsert([
            {
              id: 'secret-1',
              tenantId: 'tenant-a',
              kind: 'chunk',
              text: 'merger merger merger acquisition target merger',
              allowedScopes: ['sc:deal-room'],
            },
          ]);
          const after = await index.search({ tenantId: 'tenant-a', query: 'merger', scope: reader });
          assert.deepEqual(
            after.map((h) => h.id),
            ['pub-1']
          );
          assert.equal(after[0]!.score, before[0]!.score);
        }),
    },
    {
      name: 'enforces fail-closed scope-filter (revoked, allowedScopes, requiredScopeSets, allowedActors)',
      run: () =>
        withFixture(async ({ index }) => {
          await index.upsert([
            { id: 'public', tenantId: 't1', kind: 'chunk', text: 'handbook deployment guide' },
            {
              id: 'finance',
              tenantId: 't1',
              kind: 'chunk',
              text: 'handbook budget ledger',
              allowedScopes: ['scope:finance'],
            },
            {
              id: 'intersect',
              tenantId: 't1',
              kind: 'chunk',
              text: 'handbook combined finance legal audit',
              requiredScopeSets: [['scope:finance'], ['scope:legal']],
            },
            {
              id: 'alice-only',
              tenantId: 't1',
              kind: 'memory_claim',
              text: 'handbook user preference',
              allowedActors: ['alice'],
            },
          ]);

          // No scope passes only unrestricted doc
          assert.deepEqual(
            (await index.search({ tenantId: 't1', query: 'handbook' })).map((h) => h.id),
            ['public']
          );

          // Alice with finance scope only sees public, finance, and alice-only (not intersection)
          const aliceFinance = await index.search({
            tenantId: 't1',
            query: 'handbook',
            scope: { actorId: 'alice', activeScopeIds: ['scope:finance'] },
          });
          assert.deepEqual(aliceFinance.map((h) => h.id).sort(), ['alice-only', 'finance', 'public']);

          // Bob with both finance and legal sees public, finance, and intersect (not alice-only)
          const bobBoth = await index.search({
            tenantId: 't1',
            query: 'handbook',
            scope: { actorId: 'bob', activeScopeIds: ['scope:finance', 'scope:legal'] },
          });
          assert.deepEqual(bobBoth.map((h) => h.id).sort(), ['finance', 'intersect', 'public']);

          // Revoked scope returns nothing at all
          const revoked = await index.search({
            tenantId: 't1',
            query: 'handbook',
            scope: { actorId: 'alice', activeScopeIds: ['scope:finance'], revoked: true },
          });
          assert.equal(revoked.length, 0);

          // Respects kinds, sourceIds, and limit filters
          const limited = await index.search({
            tenantId: 't1',
            query: 'handbook',
            kinds: ['chunk'],
            limit: 1,
            scope: { actorId: 'bob', activeScopeIds: ['scope:finance', 'scope:legal'] },
          });
          assert.equal(limited.length, 1);
          assert.equal(limited[0]!.kind, 'chunk');
        }),
    },
    {
      name: 'contract review #23: keeps one tenant\'s document apart from another tenant\'s under the same id',
      run: () =>
        withFixture(async ({ index }) => {
          await index.upsert([
            { id: 'shared-id', tenantId: 'tenant-a', kind: 'chunk', sourceId: 'src-a', text: 'alpha orchard ledger' },
            { id: 'shared-id', tenantId: 'tenant-b', kind: 'chunk', sourceId: 'src-b', text: 'bravo harbor ledger' },
          ]);
          assert.equal((await index.get('tenant-a', 'shared-id'))?.text, 'alpha orchard ledger');
          assert.equal((await index.get('tenant-b', 'shared-id'))?.text, 'bravo harbor ledger');
          assert.deepEqual((await index.search({ tenantId: 'tenant-a', query: 'harbor' })).map((h) => h.id), []);
          assert.deepEqual((await index.search({ tenantId: 'tenant-a', query: 'ledger' })).map((h) => h.tenantId), ['tenant-a']);

          // Deleting in one tenant leaves the other's document.
          assert.equal(await index.delete('tenant-a', ['shared-id']), 1);
          assert.equal(await index.get('tenant-a', 'shared-id'), undefined);
          assert.equal((await index.get('tenant-b', 'shared-id'))?.text, 'bravo harbor ledger');
          assert.equal(await index.deleteBySource('tenant-a', 'src-b'), 0);
          assert.equal(await index.count('tenant-b'), 1);
        }),
    },
    {
      name: 'contract review #23: filters search and count by kinds and sourceIds',
      run: () =>
        withFixture(async ({ index }) => {
          await index.upsert([
            { id: 'c1', tenantId: 't1', kind: 'chunk', sourceId: 's1', text: 'shared keyword one' },
            { id: 'c2', tenantId: 't1', kind: 'chunk', sourceId: 's2', text: 'shared keyword two' },
            { id: 'm1', tenantId: 't1', kind: 'memory_claim', sourceId: 's1', text: 'shared keyword three' },
          ]);
          const ids = async (q: Omit<SearchIndexQuery, 'tenantId' | 'query'>) =>
            (await index.search({ tenantId: 't1', query: 'shared keyword', ...q })).map((h) => h.id).sort();
          assert.deepEqual(await ids({}), ['c1', 'c2', 'm1']);
          assert.deepEqual(await ids({ kinds: ['chunk'] }), ['c1', 'c2']);
          assert.deepEqual(await ids({ kinds: ['memory_claim'] }), ['m1']);
          assert.deepEqual(await ids({ sourceIds: ['s1'] }), ['c1', 'm1']);
          assert.deepEqual(await ids({ kinds: ['chunk'], sourceIds: ['s1'] }), ['c1']);
          assert.equal(await index.count('t1', { sourceId: 's1' }), 2);
          assert.equal(await index.count('t1', { sourceId: 'no-such-source' }), 0);
        }),
    },
  ];
}
