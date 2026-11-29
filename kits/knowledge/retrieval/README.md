# @nsym/kit-retrieval

Scope-aware hybrid retrieval orchestrator (`retrieval@1`) combining keyword, graph, and vector collectors with `Z11–Z12` fail-closed permission filtering and automatic cache invalidation on `scope.revoked`, `source.changed`, `derived.invalidated`, and `memory.changed`. Every invalidation first advances the kit's `cache-write` store fence; a search reads the fence before it reads any hit and writes its cache entry under it, so hits read before an invalidation are never cached after it (the search still returns them).

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `retrieval` |
| **Package** | `@nsym/kit-retrieval@0.1.0` |
| **Section** | `knowledge` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | `retrieval@1` |
| **Requires Ports** | `scopes@1`, `index@1` |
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
| `retrieval_cache` | `by_tenant` (`tenantId`), `by_source` (`sourceId`), `by_actor` (`actorId`), `by_scope` (`scopeId`) |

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
  - "@nsym/kit-retrieval@0.1.0"
```
