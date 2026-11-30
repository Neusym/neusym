# @neusym/kit-retrieval

Scope-aware hybrid retrieval orchestrator (`retrieval@1`) combining keyword, graph, and vector collectors with `Z11–Z12` fail-closed permission filtering and automatic cache invalidation on `scope.revoked`, `source.changed`, `derived.invalidated`, and `memory.changed`. Every invalidation first advances the kit's `cache-write` store fence; a search reads the fence before it reads any hit and writes its cache entry under it, so hits read before an invalidation are never cached after it (the search still returns them).

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `retrieval` |
| **Package** | `@neusym/kit-retrieval@0.1.0` |
| **Section** | `knowledge` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | `retrieval@1` |
| **Requires Ports** | `scopes@1`, `search-index@1` |
| **Optional Ports** | — |

## Extension Points

- **Runs:** `retrieval.search`

| Point | Kind | Stage | Phase | Optional |
|---|---|---|---|---|
| `context.build` | `collect` | `retrieved-facts` | `knowledge` | Yes |

## Events

- **Publishes:** —
- **Listens:** `scope.revoked`, `source.changed`, `derived.invalidated`, `memory.changed`

## Owned State & Collections

- **Owns:** `retrieval_cache`

| Collection | Indexes |
|---|---|
| `retrieval_cache` | `by_tenant` (`tenantId`), `by_source` (`sourceId`), `by_actor` (`actorId`), `by_scope` (`scopeId`), `by_key` (`cacheKey`), `by_kind` (`tenantId`, `recordKind`) |

Cache upkeep reads only the documents of the results involved: a miss reads its own result's documents (`by_key`) and the tenant's small per-result markers (`by_kind`) to evict the oldest beyond `maxCacheEntries`; a targeted invalidation reads the results that depend on the source, actor or scope. A new source or claim can match any cached query, so it still retires every cached result, by advancing the kit's `cache-generation` store fence (an entry is served only in the generation it was written in) rather than deleting each one; retired results are evicted first. Hit, miss and invalidation counts are buffered per kit instance and written to that instance's own `__stats__:<id>` document at most once a second per tenant; `getCacheStats` writes the buffer first and sums the tenant's stats documents.

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `cacheEnabled` | `boolean` | `true` | No | — |
| `maxContextHits` | `integer` | `5` | No | *(min: 0)* |
| `includeCandidatesInContext` | `boolean` | `false` | No | — |
| `cacheTtlSeconds` | `integer` | `300` | No | *(min: 0)* |
| `maxCacheEntries` | `integer` | `500` | No | *(min: 1)* |
| `fusionStrategy` | `"rrf"` \| `"max"` | `"rrf"` | No | How hits from multiple retrievers are combined: 'rrf' (Reciprocal Rank Fusion) when 2+ retrievers contribute, or 'max' (highest raw score). |
| `rrfK` | `integer` | `60` | No | Reciprocal Rank Fusion constant k (score contribution = 1 / (k + rank)). *(min: 1)* |

## Workspace Wiring

```yaml
level: review
kits:
  - "@neusym/kit-retrieval@0.1.0"
```
