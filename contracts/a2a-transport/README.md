# @neusym/contract-a2a-transport

Open `Apache-2.0` driver port contract for Agent-to-Agent transport drivers (`a2a-transport@1`).

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-a2a-transport@0.1.0` |
| **Port** | `a2a-transport@1` |
| **Kind** | `driver` |
| **Slot Kind** | `service-port` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | `http`, `test-only` |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Driver Port Members & Tenant Binding

| Member | Allowed in Guard Phase 1 (`readMembers`) | Tenant Binding (`tenantBinding`) |
|---|---|---|
| `fetchAgentCard` | Yes | `{"arg":0,"field":"tenantId"}` |
| `sendTask` | No | `{"arg":0,"field":"tenantId"}` |
| `getTask` | Yes | `{"arg":0,"field":"tenantId"}` |
| `cancelTask` | No | `{"arg":0,"field":"tenantId"}` |

## Purpose

Defines the transport boundary (`A2aTransportDriver`, which kits call context-first through `KitDriverPort<A2aTransportDriver>` from `@neusym/sdk`), the A2A v1.0 Agent Card, message and task types, `computeAgentCardSha256`, the `A2A_*` error codes, and `buildA2aTransportContractCases`. `a2a@1` providers use it to discover peer Agent Cards and send, query, and cancel tasks through the deterministic test driver (`a2a-transport-scripted`) or the production HTTPS JSON-RPC 2.0 driver (`a2a-transport-http`).
