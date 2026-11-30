# @neusym/contract-operations

External effect journal (PREPARED..CONFIRMED/REJECTED/UNKNOWN) and outcome reconciliation.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-operations@0.1.0` |
| **Port** | `operations@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | — |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Owned Events

| Event Type | Publisher | Description |
|---|---|---|
| `operation.changed` | Kit provider | Emitted when a journaled external operation changes state. Payload: { opKey, status, previousStatus?, toolName, taskId?, runId? }. |
