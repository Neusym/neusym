# @neusym/contract-embedding

Versioned text-to-vector embedding interface (by-need for semantic search).

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-embedding@0.1.0` |
| **Port** | `embedding@1` |
| **Kind** | `driver` |
| **Slot Kind** | `service-port` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | `vectors` |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Driver Port Members & Tenant Binding

| Member | Allowed in Guard Phase 1 (`readMembers`) | Tenant Binding (`tenantBinding`) |
|---|---|---|
| `id` | Yes | — |
| `embed` | Yes | `{"ctx":1}` |
| `dimensions` | Yes | `{"ctx":0}` |
