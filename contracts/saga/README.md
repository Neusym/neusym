# @neusym/contract-saga

Open `Apache-2.0` kit port contract for durable compensating transaction coordinators (`saga@1`).

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-saga@0.1.0` |
| **Port** | `saga@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | — |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Owned Events

| Event Type | Publisher | Description |
|---|---|---|
| `saga.changed` | Kit provider | Emitted when a saga changes lifecycle state. Payload: { sagaId, sagaKey, status, previousStatus?, rootTaskId? }. |
| `saga.compensation_failed` | Kit provider | Emitted when a saga compensation step fails definitively. Payload: { sagaId, sagaKey, stepKey, compensateToolName, errorCode? }. |

## Purpose

Defines `SagaPort` (including the optional `resumeStalledCompensations` sweeper, which takes over `compensating` sagas whose compensation lease expired), saga and step lifecycle records, reverse-order compensation request/result shapes, event constants (`saga.changed`, `saga.compensation_failed`), and reusable contract test cases consumed by `@neusym/cli`, `@neusym/server`, and `saga@1` providers.
