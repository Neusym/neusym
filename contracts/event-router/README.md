# @neusym/contract-event-router

Port contract (`event-router@1`) and event definitions (`route.decided`, `route.ignored`, `route.escalated`) for hybrid rule-based and governed LLM-checked semantic event routing.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-event-router@0.1.0` |
| **Port** | `event-router@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | `rule-routing`, `semantic-llm-check` |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Owned Events

| Event Type | Publisher | Description |
|---|---|---|
| `route.decided` | Kit provider | Emitted when an event is routed (by symbolic rule or validated LLM semantic check) to a downstream task. Payload: { decisionId, sourceEventId, sourceEventType, strategy, routeId, urgency, confidence?, reasonCode?, targetTaskId, routerTaskId? }. |
| `route.ignored` | Kit provider | Emitted when a semantic check or fallback decides an event needs no downstream action. Payload: { decisionId, sourceEventId, sourceEventType, strategy, confidence?, reasonCode?, routerTaskId? }. |
| `route.escalated` | Kit provider | Emitted when a semantic check, low-confidence gate, or check failure escalates an event for human attention. Payload: { decisionId, sourceEventId, sourceEventType, strategy, routeId?, urgency, confidence?, reasonCode?, routerTaskId? }. |
