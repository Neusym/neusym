# @nsym/kit-ingestion

Deterministic source ingestion and chunking kit (`ingestion@1`) with actor/scope read filtering, `indexedContentHash` tracking, `index@1` chunk synchronization, and `source.changed` publication (which `search-vector` consumes to re-embed changed chunks).

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `ingestion` |
| **Package** | `@nsym/kit-ingestion@0.1.0` |
| **Section** | `knowledge` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | `ingestion@1` |
| **Requires Ports** | `scopes@1`, `index@1` |
| **Optional Ports** | — |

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
  - "@nsym/kit-ingestion@0.1.0"
```
