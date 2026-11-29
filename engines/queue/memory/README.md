# @nsym/engine-queue-memory

In-memory leased work queue with rising fencing epochs for CI.

## Manifest Overview

| Field | Value |
|---|---|
| **Engine ID** | `queue-memory` |
| **Package** | `@nsym/engine-queue-memory@0.1.0` |
| **Port** | `queue@1` |
| **Target Profile** | `test` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Network Access** | No (`network: false`) |
| **Capabilities** | `lease`, `fencing`, `priority`, `fair-lease`, `push-notify` |
| **Requires Ports** | — |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `leaseMs` | `integer` | `60000` | No | *(min: 1)* |

## Profile / Override Binding

```json
{
  "queue": {
    "driver": "@nsym/engine-queue-memory",
    "config": {},
    "secrets": {}
  }
}
```
