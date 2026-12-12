# @neusym/contract-choices

Contract for `choices@1`: choice requests that ask an actor to pick one of two to eight options (id, label, optional description) with a recommended option, an optional default taken after a wait, and optional roles allowed to answer. An answer is recorded as the answering actor's own (`answerChoice` is a host member), and a request settles once, as `answered`, `expired` or `cancelled`, waking the asking task through a `signal.resolved` of kind `choice`. The `choice.request` tool's settled result is a closed summary (request id, status, chosen option id, whether the default was used, the answering actor), never free text.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-choices@0.1.0` |
| **Port** | `choices@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | — |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Owned Events

| Event Type | Publisher | Description |
|---|---|---|
| `choice.requested` | Kit provider | Emitted when a choice request opens. Payload carries ids and counts only: { choiceId, optionCount, authorKind, taskId?, runId?, goalId? }; never the question or the options' text. |
| `choice.answered` | Kit provider | Emitted when a choice request is answered, by an actor or by its default after the wait. Payload: { choiceId, optionId, usedDefault, answeredBy?, taskId?, goalId? }. |
| `choice.expired` | Kit provider | Emitted when a choice request with no default passes its wait unanswered. Payload: { choiceId, taskId?, goalId? }. |
