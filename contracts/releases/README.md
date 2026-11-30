# @neusym/contract-releases

Safe rollout lifecycle for versioned agent definitions: held-out eval gating, compatibility guards, shadow-mode side-effect blocking, promotion, and rollback.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-releases@0.1.0` |
| **Port** | `releases@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | — |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Owned Events

| Event Type | Publisher | Description |
|---|---|---|
| `release.changed` | Kit provider | Emitted when an agent release candidate is created, blocked, promoted, rolled back, superseded, or revoked. |
