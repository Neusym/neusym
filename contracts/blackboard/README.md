# @neusym/contract-blackboard

Leased path claims for coordinating concurrent workers on shared resource scopes.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-blackboard@0.1.0` |
| **Port** | `blackboard@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | — |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Owned Events

| Event Type | Publisher | Description |
|---|---|---|
| `blackboard.changed` | Kit provider | Emitted when a path lease is acquired, renewed, or released. Payload: { resourceScope, holderRunId, holderTaskId?, leaseId, action } (no paths). |
| `blackboard.contract_changed` | Kit provider | Emitted when a blackboard interface contract is published, revised, or invalidated. Payload: { resourceScope, contractKey, version, sha256, action }. |
