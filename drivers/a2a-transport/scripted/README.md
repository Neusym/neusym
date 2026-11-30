# @neusym/driver-a2a-transport-scripted

Deterministic offline scripted A2A v1.0 transport driver driver (`a2a-transport@1`) for unit, contract, and acceptance testing.

## Manifest Overview

| Field | Value |
|---|---|
| **Driver ID** | `a2a-transport-scripted` |
| **Package** | `@neusym/driver-a2a-transport-scripted@0.1.0` |
| **Port** | `a2a-transport@1` |
| **Target Profile** | `test` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Network Access** | No (`network: false`) |
| **Capabilities** | `test-only` |
| **Requires Ports** | — |

## Configuration (`configSchema`)

No configuration options (`{}`).

## Profile / Override Binding

```json
{
  "a2a-transport": {
    "driver": "@neusym/driver-a2a-transport-scripted",
    "config": {},
    "secrets": {}
  }
}
```

## Purpose

Provides deterministic in-memory peer Agent Cards and scripted `sendTask` / `getTask` / `cancelTask` handlers injected via `runtimeOverrides['a2a-transport']` with zero network I/O.
