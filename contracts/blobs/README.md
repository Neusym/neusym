# @neusym/contract-blobs

Content-addressed (SHA-256) immutable binary/text storage.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-blobs@0.1.0` |
| **Port** | `blobs@1` |
| **Kind** | `engine` |
| **Slot Kind** | `service-port` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | `content-addressed`, `durable` |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Engine Port Members & Tenant Binding

| Member | Allowed in Guard Phase 1 (`readMembers`) | Tenant Binding (`tenantBinding`) |
|---|---|---|
| `put` | No | `{"arg":0}` |
| `get` | Yes | `{"arg":0}` |
| `has` | Yes | `{"arg":0}` |
| `delete` | No | `{"arg":0}` |
