# @neusym/kit-search-keyword

Full-text BM25 retrieval collector querying `search-index@1` with fail-closed scope intersection during `retrieval.search`.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `search-keyword` |
| **Package** | `@neusym/kit-search-keyword@0.1.0` |
| **Section** | `knowledge` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | — |
| **Requires Ports** | `search-index@1`, `scopes@1` |
| **Optional Ports** | — |

## Extension Points

| Point | Kind | Stage | Phase | Optional |
|---|---|---|---|---|
| `retrieval.search` | `collect` | `keyword-search` | `retrieve` | No |

## Events

- **Publishes:** —
- **Listens:** `source.changed`

## Configuration (`configSchema`)

No configuration options (`{}`).

## Workspace Wiring

```yaml
level: review
kits:
  - "@neusym/kit-search-keyword@0.1.0"
```
