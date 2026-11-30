# @neusym/contract-vault

Short-lived scoped credential leases and output/trace secret redaction.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-vault@0.1.0` |
| **Port** | `vault@1` |
| **Kind** | `driver` |
| **Slot Kind** | `service-port` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | `redact`, `dynamic-lease` |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Driver Port Members & Tenant Binding

| Member | Allowed in Guard Phase 1 (`readMembers`) | Tenant Binding (`tenantBinding`) |
|---|---|---|
| `lease` | No | `"none"` |
| `revoke` | No | `"none"` |
| `redact` | Yes | `"none"` |
