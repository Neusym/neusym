# @neusym/driver-search-index-local-fts

Durable local full-text index driver backed by node:sqlite WAL inverted index.

## Manifest Overview

| Field | Value |
|---|---|
| **Driver ID** | `search-index-local-fts` |
| **Package** | `@neusym/driver-search-index-local-fts@0.1.0` |
| **Port** | `search-index@1` |
| **Target Profile** | `local` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Network Access** | No (`network: false`) |
| **Capabilities** | `durable`, `fts`, `scope-filter` |
| **Requires Ports** | — |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `path` | `string` | — | Yes | *(minLength: 1)* |

## Profile / Override Binding

```json
{
  "search-index": {
    "driver": "@neusym/driver-search-index-local-fts",
    "config": {},
    "secrets": {}
  }
}
```
