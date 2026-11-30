# @neusym/engine-blobs-memory

In-memory SHA-256 content-addressed blob store for CI.

## Manifest Overview

| Field | Value |
|---|---|
| **Engine ID** | `blobs-memory` |
| **Package** | `@neusym/engine-blobs-memory@0.1.0` |
| **Port** | `blobs@1` |
| **Target Profile** | `test` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Network Access** | No (`network: false`) |
| **Capabilities** | `content-addressed` |
| **Requires Ports** | — |

## Configuration (`configSchema`)

No configuration options (`{}`).

## Profile / Override Binding

```json
{
  "blobs": {
    "driver": "@neusym/engine-blobs-memory",
    "config": {},
    "secrets": {}
  }
}
```
