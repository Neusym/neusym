# @neusym/engine-telemetry-jsonl

Local JSONL trace writer and per-task cost summary.

## Manifest Overview

| Field | Value |
|---|---|
| **Engine ID** | `telemetry-jsonl` |
| **Package** | `@neusym/engine-telemetry-jsonl@0.1.0` |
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
    "driver": "@neusym/engine-telemetry-jsonl",
    "config": {},
    "secrets": {}
  }
}
```
