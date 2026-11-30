# @neusym/contract-queue

Leased work queue with heartbeat renewal and rising fencing epochs.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-queue@0.1.0` |
| **Port** | `queue@1` |
| **Kind** | `engine` |
| **Slot Kind** | `service-port` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | `durable`, `lease`, `fencing`, `priority`, `fair-lease`, `push-notify` |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Engine Port Members & Tenant Binding

| Member | Allowed in Guard Phase 1 (`readMembers`) | Tenant Binding (`tenantBinding`) |
|---|---|---|
| `enqueue` | No | `{"arg":0,"field":"tenantId"}` |
| `lease` | No | `"platform"` |
| `heartbeat` | No | `"platform"` |
| `complete` | No | `"platform"` |
| `fail` | No | `"platform"` |
| `getJob` | Yes | `{"arg":0}` |
| `listJobs` | Yes | `{"arg":1,"field":"tenantId"}` |
| `listAllJobs` | Yes | `"platform"` |
