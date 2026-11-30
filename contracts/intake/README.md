# @neusym/contract-intake

Trigger admission, delivery deduplication, and business-intent correlation.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-intake@0.1.0` |
| **Port** | `intake@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | — |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Owned Extension Points

| Point | Phases | Requires Authority | Description |
|---|---|---|---|
| `trigger.admit` | `guard`: `identity` → `policy` | No | Admission guards evaluated before an incoming trigger creates a task. |

## Owned Events

| Event Type | Publisher | Description |
|---|---|---|
| `intake.accepted` | Kit provider | Emitted when an incoming trigger is admitted as a task. |
| `intake.rejected` | Kit provider | Emitted when an incoming trigger is rejected. |
| `external.event.received` | Kit provider | Emitted when an authenticated external domain event is ingested onto the event bus for rule or semantic routing. |
