# @neusym/engine-telemetry-memory

In-memory trace & cost collector for test assertions.

## Manifest Overview

| Field | Value |
|---|---|
| **Engine ID** | `telemetry-memory` |
| **Package** | `@neusym/engine-telemetry-memory@0.1.0` |
| **Port** | `telemetry@1` |
| **Target Profile** | `test` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Network Access** | No (`network: false`) |
| **Capabilities** | `traces`, `cost`, `read` |
| **Requires Ports** | — |

## Configuration (`configSchema`)

No configuration options (`{}`).

## Profile / Override Binding

```json
{
  "telemetry": {
    "driver": "@neusym/engine-telemetry-memory",
    "config": {},
    "secrets": {}
  }
}
```
