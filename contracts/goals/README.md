# @neusym/contract-goals

Finite & continuous goals with monotonic revision, scope, and acceptance criteria.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-goals@0.1.0` |
| **Port** | `goals@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | — |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Owned Events

| Event Type | Publisher | Description |
|---|---|---|
| `goal.revised` | Kit provider | Emitted when a goal revision changes. Payload: { goalId, revision, previousRevision }. |
| `goal.status_changed` | Kit provider | Emitted when setGoalStatus moves a goal to another status (paused, resumed, achieved, reopened or cancelled), in the same commit as the change. Payload: { goalId, status, previousStatus, revision }. |
