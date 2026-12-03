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
| **Optional Ports** | `tools@1`, `jobs@1`, `retrieval@1` |

## Extension Points

| Point | Kind | Stage | Phase | Optional |
|---|---|---|---|---|
| `retrieval.search` | `collect` | `vector-search` | `retrieve` | No |

## Events

- **Publishes:** —
- **Listens:** `source.changed`, `derived.invalidated`, `memory.changed` (`source.changed` re-embeds or drops a source's chunks; `derived.invalidated` drops only the listed `derivedIds`, never the source's own chunks; `memory.changed` follows claims)

## Embedding Outside Event Delivery

Embedding waits on `embedding@1`, so the handlers never do it themselves when `jobs@1` is bound (`worker-pool`). A handler deletes at once what left the index (a deleted or updated source's old chunks, an invalidated claim, invalidated derivations), so it leaves vector search in the same delivery, and defers what needs embedding to `search-vector/embed` jobs of at most 64 documents each, which the host's workers run (`workers@1` `runPending`: `neusym run`, `neusym work`, the final event flush of every other CLI command, and the server's worker loop). An embedding outage fails the job, which is retried with backoff; it never holds event delivery.

A job reads the index documents when it runs, under the context of the delivery that deferred it, and writes under a fence of its source (or document). Every deletion advances that fence first, so a job that read a document before it was deleted has its write refused (`FENCE_STALE`) and runs again from the index as it then is: it cannot put back a revoked or invalidated document, or an updated source's old text.

A job that wrote embeddings retires the tenant's `retrieval@1` search cache, as a new source does: a search made between the delivery and the job may have cached hits without them, and no event tells `retrieval` they arrived.

Without `jobs@1` bound there is no worker to defer to, and the handlers embed in the delivery as before.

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
