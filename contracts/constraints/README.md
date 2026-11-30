# @neusym/contract-constraints

Contract for `constraints@1`: versioned, scope-matched deterministic constraints (`never`, `always`, `required_check`, `split_rule`) capped at 240 single-line characters per rule, participating in `context.build`, `completion-gate`, `planner`, `evals`, `proposals`, and `release-manager`.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-constraints@0.1.0` |
| **Port** | `constraints@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | `versioned-constraints` |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Owned Events

| Event Type | Publisher | Description |
|---|---|---|
| `constraints.changed` | Kit provider | Emitted when a constraint set version is registered, activated, or deactivated. Payload carries name, versionId, version, action, and releaseId only. |
