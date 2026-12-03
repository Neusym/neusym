# @neusym/driver-queue-memory

In-memory leased work queue with rising fencing epochs for CI.

- **Pruning:** it keeps every job until `pruneCompleted(olderThanMs)` deletes the `done` and `dead` ones last updated longer ago than that (on the injected clock) and returns how many went; open jobs are never touched.

## Manifest Overview

| Field | Value |
|---|---|
| **Driver ID** | `queue-memory` |
| **Package** | `@neusym/driver-queue-memory@0.1.0` |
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
    "driver": "@neusym/driver-queue-memory",
    "config": {},
    "secrets": {}
  }
}
```
