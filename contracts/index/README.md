# @neusym/contract-index

Tenant- and scope-aware full-text (and optional vector) search index.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-index@0.1.0` |
| **Port** | `index@1` |
| **Kind** | `engine` |
| **Slot Kind** | `service-port` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | `durable`, `fts`, `vector`, `scope-filter` |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Engine Port Members & Tenant Binding

| Member | Allowed in Guard Phase 1 (`readMembers`) | Tenant Binding (`tenantBinding`) |
|---|---|---|
| `upsert` | No | `{"arg":0,"field":"tenantId","each":true}` |
| `delete` | No | `{"arg":0}` |
| `deleteBySource` | No | `{"arg":0}` |
| `get` | Yes | `{"arg":0}` |
| `search` | Yes | `{"arg":0,"field":"tenantId"}` |
| `count` | Yes | `{"arg":0}` |
