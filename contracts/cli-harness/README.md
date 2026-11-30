# @neusym/contract-cli-harness

Runs an external command-line agent inside a runner@1 session and reports its events.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-cli-harness@0.1.0` |
| **Port** | `cli-harness@1` |
| **Kind** | `engine` |
| **Slot Kind** | `service-port` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | `streaming`, `multi-adapter`, `test-only` |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Engine Port Members & Tenant Binding

| Member | Allowed in Guard Phase 1 (`readMembers`) | Tenant Binding (`tenantBinding`) |
|---|---|---|
| `run` | No | `{"arg":0,"field":"tenantId"}` |
| `describeAdapter` | Yes | `"none"` |
