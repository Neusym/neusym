# @neusym/engine-index-memory

In-memory keyword & scope-filtered index so every kit runs in CI.

## Manifest Overview

| Field | Value |
|---|---|
| **Engine ID** | `index-memory` |
| **Package** | `@neusym/engine-index-memory@0.1.0` |
| **Port** | `index@1` |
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
  "index": {
    "driver": "@neusym/engine-index-memory",
    "config": {},
    "secrets": {}
  }
}
```
