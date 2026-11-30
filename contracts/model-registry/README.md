# @neusym/contract-model-registry

Tenant-scoped model catalog tracking provider, context window, token pricing, capability tags, and lifecycle health status.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-model-registry@0.1.0` |
| **Port** | `model-registry@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | `pricing`, `capabilities`, `lifecycle` |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Owned Events

| Event Type | Publisher | Description |
|---|---|---|
| `model.registry_changed` | Kit provider | Emitted when a cataloged model entry is registered or its pricing/lifecycle status changes. Payload: { modelId, provider, status, action }. |
