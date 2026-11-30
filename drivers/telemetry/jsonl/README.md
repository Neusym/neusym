# @neusym/driver-telemetry-jsonl

Local JSONL trace writer and per-task cost summary.

## Manifest Overview

| Field | Value |
|---|---|
| **Driver ID** | `telemetry-jsonl` |
| **Package** | `@neusym/driver-telemetry-jsonl@0.1.0` |
| **Port** | `telemetry@1` |
| **Target Profile** | `local` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Network Access** | No (`network: false`) |
| **Capabilities** | `traces`, `cost`, `read` |
| **Requires Ports** | — |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `file` | `string` | — | Yes | *(minLength: 1)* |

## Profile / Override Binding

```json
{
  "telemetry": {
    "driver": "@neusym/driver-telemetry-jsonl",
    "config": {},
    "secrets": {}
  }
}
```
