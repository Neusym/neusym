# @neusym/contract-telemetry

Diagnostic trace, span, and per-task cost export sink; drivers with the `read` capability also read spans back by trace, run or session.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-telemetry@0.1.0` |
| **Port** | `telemetry@1` |
| **Kind** | `driver` |
| **Slot Kind** | `service-port` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | `traces`, `cost`, `otlp`, `read` |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Driver Port Members & Tenant Binding

| Member | Allowed in Guard Phase 1 (`readMembers`) | Tenant Binding (`tenantBinding`) |
|---|---|---|
| `recordSpan` | No | `{"arg":0,"field":"tenantId"}` |
| `recordEvent` | No | `{"arg":0,"field":"tenantId"}` |
| `recordCost` | No | `{"arg":0,"field":"tenantId"}` |
| `readSpans` | Yes | `{"arg":0,"field":"tenantId"}` |
