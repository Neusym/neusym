# @neusym/driver-telemetry-memory

In-memory trace & cost collector for test assertions.

## Manifest Overview

| Field | Value |
|---|---|
| **Driver ID** | `telemetry-memory` |
| **Package** | `@neusym/driver-telemetry-memory@0.1.0` |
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
    "driver": "@neusym/driver-telemetry-memory",
    "config": {},
    "secrets": {}
  }
}
```
