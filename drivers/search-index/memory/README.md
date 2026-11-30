# @neusym/driver-search-index-memory

In-memory keyword & scope-filtered index so every kit runs in CI.

## Manifest Overview

| Field | Value |
|---|---|
| **Driver ID** | `search-index-memory` |
| **Package** | `@neusym/driver-search-index-memory@0.1.0` |
| **Port** | `search-index@1` |
| **Target Profile** | `test` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Network Access** | No (`network: false`) |
| **Capabilities** | `fts`, `scope-filter` |
| **Requires Ports** | — |

## Configuration (`configSchema`)

No configuration options (`{}`).

## Profile / Override Binding

```json
{
  "search-index": {
    "driver": "@neusym/driver-search-index-memory",
    "config": {},
    "secrets": {}
  }
}
```
