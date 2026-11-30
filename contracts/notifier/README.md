# @neusym/contract-notifier

Delivers pending approval and escalation notices to human operators.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-notifier@0.1.0` |
| **Port** | `notifier@1` |
| **Kind** | `engine` |
| **Slot Kind** | `service-port` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | `inbox`, `webhook` |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Engine Port Members & Tenant Binding

| Member | Allowed in Guard Phase 1 (`readMembers`) | Tenant Binding (`tenantBinding`) |
|---|---|---|
| `notify` | No | `{"arg":0,"field":"tenantId"}` |
| `listNotices` | Yes | `{"arg":0,"field":"tenantId"}` |
| `acknowledge` | No | `{"arg":0}` |
