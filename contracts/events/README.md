# @neusym/contract-events

Events no port contract owns: those the kernel publishes itself ("publisher": "kernel"; no kit may publish them), and those whose publishing kit's port contract is not built yet (they move into it once it is).

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-events@0.1.0` |
| **Kind** | `events` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | — |
| **Contract Suite** | No |

## Owned Events

| Event Type | Publisher | Description |
|---|---|---|
| `guard.refused` | `kernel` | Published by the kernel when a guard point run ends in deny or require_approval, at every point: point, decision, code and decidedBy (and tool and effect for action.authorize), never the reason text. |
| `bus.dead_lettered` | `kernel` | Published by the kernel when a dead-letter event consumer exhausts retry attempts on an event and sets it aside. Payload: { consumerId, eventSeq, eventType, attempts }. |
| `operator.acted` | `kernel` | Published by the kernel when a host records a change an operator made outside any run (neusym seeds apply), with the operator as the event's actor. Payload: { action, subjects: [{ ref, outcome, ids? }], reason? }; ids, never the content changed. |
| `resilience.breaker_opened` | Kit provider | Emitted when a tool circuit breaker transitions into the open (quarantined) state after consecutive failures. Payload: { toolName, consecutiveFailures, openUntilMs, lastErrorCode? }. |
| `resilience.breaker_closed` | Kit provider | Emitted when a previously open tool circuit breaker closes after a successful call. Payload: { toolName }. |
