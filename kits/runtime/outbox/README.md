# @neusym/kit-outbox

Shelved outbox scaffold superseded by atomic `store@1` transactional event appends, `bus@1` per-subscriber cursors, and `operation-journal`.

> **Status (Shelved Scaffold):** Shelved: store saves events atomically and bus delivers them via event_cursors; revisit only if relaying to an external broker (Kafka/NATS).

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `outbox` |
| **Package** | `@neusym/kit-outbox@0.1.0` |
| **Section** | `runtime` |
| **Status** | Shelved Scaffold |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | — |
| **Requires Ports** | `tasks@1`, `queue@1`, `identity@1` |
| **Optional Ports** | — |
| **Required Capabilities** | `store@1`: `durable`, `fencing` |

## Configuration (`configSchema`)

No configuration options (`{}`).
