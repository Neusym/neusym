# @neusym/kit-ingestion

Deterministic source ingestion and chunking kit (`ingestion@1`) with actor/scope read filtering, `indexedContentHash` tracking, `search-index@1` chunk synchronization, and `source.changed` publication (which `search-vector` consumes to re-embed changed chunks).

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `ingestion` |
| **Package** | `@neusym/kit-ingestion@0.1.0` |
| **Section** | `knowledge` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | `ingestion@1` |
| **Requires Ports** | `scopes@1`, `search-index@1` |
| **Optional Ports** | — |

## Sources

A tenant has one source per `externalId`. A new source's id derives from its `externalId` (`src_<hash>`), so two
first ingests that race write the same document: the store's version check lets one create it and the other runs
again as an update (or as a no-op for the same content). Racing ingests of one source land one after the other, and
whichever finishes indexing last leaves `search-index@1` holding the chunks the store holds. Sources created before this
keep their random ids and are still found by `externalId`.

Writes follow the read rule. Reads show a source only to the actors its `allowedActors` name and to actors holding one
of its `allowedScopes` (a context with no actor reads everything, a revoked actor nothing). An actor who may not read
a source cannot replace it: `ingestSource` for its `externalId` refuses with `SOURCE_WRITE_DENIED` (even for the same
content, which would return the stored record). It cannot delete it either: `deleteSource` answers `deleted: false`,
as for a missing source, and leaves its index entries alone.

## Events

- **Publishes:** `source.changed`
- **Listens:** —

## Owned State & Collections

- **Owns:** `source_doc`, `source_chunk`

| Collection | Indexes |
|---|---|
| `source_docs` | `by_external_id` (`externalId`), `by_tenant` (`tenantId`), `by_status` (`status`) |
| `source_chunks` | `by_source` (`sourceId`) |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `defaultChunkSize` | `integer` | `1000` | No | *(min: 64)* |
| `defaultChunkOverlap` | `integer` | `100` | No | *(min: 0)* |

## Workspace Wiring

```yaml
level: review
kits:
  - "@neusym/kit-ingestion@0.1.0"
```
