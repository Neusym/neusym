# @neusym/contract-runner

Isolated offline container execution with patch extraction and bounded inline output.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-runner@0.1.0` |
| **Port** | `runner@1` |
| **Kind** | `driver` |
| **Slot Kind** | `service-port` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | `offline-container`, `microvm`, `test-only`, `sessions`, `interactive-sessions` |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Driver Port Members & Tenant Binding

| Member | Allowed in Guard Phase 1 (`readMembers`) | Tenant Binding (`tenantBinding`) |
|---|---|---|
| `exec` | No | `"none"` |
| `openSession` | No | `{"arg":0,"field":"tenantId"}` |
| `execInSession` | No | `{"arg":0,"field":"tenantId"}` |
| `spawnInSession` | No | `{"arg":0,"field":"tenantId"}` |
| `readSessionFiles` | Yes | `{"arg":0,"field":"tenantId"}` |
| `exportSessionArchive` | No | `{"arg":0,"field":"tenantId"}` |
| `closeSession` | No | `{"arg":0,"field":"tenantId"}` |
| `reapExpiredSessions` | No | `"platform"` |
| `limits` | Yes | `"none"` |
