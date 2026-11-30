# @neusym/contract-scopes

Actor scopes inside one tenant, producer allow-lists, and scope.revoked publication.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-scopes@0.1.0` |
| **Port** | `scopes@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | — |
| **Contract Suite** | Yes (`build*ContractCases`) |
| **Host-Only Members** | `grantScope`, `revokeScope` |

## Owned Events

| Event Type | Publisher | Description |
|---|---|---|
| `scope.revoked` | Kit provider | Emitted when an actor scope is revoked. |
