# @neusym/driver-index-memory

In-memory keyword & scope-filtered index so every kit runs in CI.

## Manifest Overview

| Field | Value |
|---|---|
| **Driver ID** | `index-memory` |
| **Package** | `@neusym/driver-index-memory@0.1.0` |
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
    "driver": "@neusym/driver-index-memory",
    "config": {},
    "secrets": {}
  }
}
```
