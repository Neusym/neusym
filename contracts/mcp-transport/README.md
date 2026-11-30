# @neusym/contract-mcp-transport

Invokes remote MCP servers to inspect tool schemas and execute pinned remote tools.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-mcp-transport@0.1.0` |
| **Port** | `mcp-transport@1` |
| **Kind** | `driver` |
| **Slot Kind** | `service-port` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | `stdio`, `http`, `test-only` |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Driver Port Members & Tenant Binding

| Member | Allowed in Guard Phase 1 (`readMembers`) | Tenant Binding (`tenantBinding`) |
|---|---|---|
| `listTools` | Yes | `{"arg":0,"field":"tenantId"}` |
| `callTool` | No | `{"arg":0,"field":"tenantId"}` |

## Owned Events

| Event Type | Publisher | Description |
|---|---|---|
| `mcp.schema_drift` | Kit provider | Emitted when a pinned remote MCP tool schema hash differs from its expected pin or disappears. Payload: { server, remoteName, expectedSha256, actualSha256?, reason }. |
