# @nsym/contract-a2a-transport

Open `Apache-2.0` engine port contract for Agent-to-Agent transport drivers (`a2a-transport@1`).

## Contract Overview

| Field | Value |
|---|---|
| **Port** | `a2a-transport@1` |
| **Kind** | `engine` (`service-port`) |
| **Edition** | Open Source (`Apache-2.0`) |
| **Capabilities** | `http`, `test-only` |
| **Members** | `fetchAgentCard`, `sendTask`, `getTask`, `cancelTask` |
| **Read Members** | `fetchAgentCard`, `getTask` |
| **Tenant Binding** | Context-first `tenantId` binding on argument `0` for all members |
| **Contract Suite** | Yes (`buildA2aTransportContractCases`) |

## Purpose

Defines the transport boundary (`A2aTransportEngine` and kit-facing context-first `A2aTransportKitPort`) used by `a2a@1` providers to discover peer Agent Cards and invoke JSON-RPC 2.0 operations cleanly across deterministic test drivers (`a2a-transport-scripted`) and production HTTPS drivers (`a2a-transport-http`).
