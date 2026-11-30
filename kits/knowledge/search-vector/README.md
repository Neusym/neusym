# @neusym/kit-search-vector

Semantic dense-vector retrieval collector backed by `embedding@1`, storing tenant-scoped embeddings and enforcing `Z12` scope intersection during hybrid `retrieval.search`. With `tools@1` bound it registers `search_vector.query`, whose hits (ingested document text) are returned untrusted so the reading run is tainted, and `search_vector.sync`.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `search-vector` |
| **Package** | `@neusym/kit-search-vector@0.1.0` |
| **Section** | `knowledge` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | — |
| **Requires Ports** | `scopes@1`, `search-index@1`, `embedding@1` |
| **Optional Ports** | `tools@1` |

## Extension Points

| Point | Kind | Stage | Phase | Optional |
|---|---|---|---|---|
| `retrieval.search` | `collect` | `vector-search` | `retrieve` | No |

## Events

- **Publishes:** —
- **Listens:** `source.changed`, `derived.invalidated`, `memory.changed` (`source.changed` re-embeds or drops a source's chunks; `derived.invalidated` drops only the listed `derivedIds`, never the source's own chunks; `memory.changed` follows claims)

## Owned State & Collections

- **Owns:** `vector_embedding`

| Collection | Indexes |
|---|---|
| `vector_embeddings` | `by_tenant` (`tenantId`), `by_source` (`sourceId`), `by_kind` (`kind`) |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `minSimilarity` | `number` | `0.15` | No | Minimum cosine similarity threshold in [-1, 1] for returning a vector match. *(min: -1, max: 1)* |
| `maxScanDocs` | `integer` | `5000` | No | How many stored embeddings a query reads at a time. Every embedding of the tenant is scored, one page of this size after another. *(min: 1)* |
| `model` | `string` | — | No | Optional embedding model id override forwarded to embedding@1. *(minLength: 1)* |

## Workspace Wiring

```yaml
level: review
kits:
  - "@neusym/kit-search-vector@0.1.0"
```
