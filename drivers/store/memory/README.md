# @neusym/driver-store-memory

In-memory reference store with CAS, declared indexes, fencing, and recovery mode.

## Manifest Overview

| Field | Value |
|---|---|
| **Driver ID** | `store-memory` |
| **Package** | `@neusym/driver-store-memory@0.1.0` |
| **Port** | `store@1` |
| **Target Profile** | `test` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Network Access** | No (`network: false`) |
| **Capabilities** | `fencing` |
| **Requires Ports** | — |

## Configuration (`configSchema`)

No configuration options (`{}`).

## Profile / Override Binding

```json
{
  "store": {
    "driver": "@neusym/driver-store-memory",
    "config": {},
    "secrets": {}
  }
}
```
