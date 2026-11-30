# @neusym/contract-a2a

Open `Apache-2.0` kit port contract for Agent-to-Agent (`a2a@1`) protocol federation.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-a2a@0.1.0` |
| **Port** | `a2a@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | — |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Owned Events

| Event Type | Publisher | Description |
|---|---|---|
| `a2a.task_dispatched` | Kit provider | Emitted when an inbound or outbound A2A task exchange is admitted or dispatched. Payload: { exchangeId, direction, peerId, externalTaskId, localTaskId?, state }. |
| `a2a.task_settled` | Kit provider | Emitted when an A2A task exchange reaches a terminal state. Payload: { exchangeId, direction, peerId, externalTaskId, localTaskId?, state }. |

## Purpose

Defines the typed `A2aPort` interface, exchange records (`A2aExchangeRecord`), inbound tainted admission and outbound pinned peer delegation shapes (reusing the A2A v1.0 Agent Card, message and task types from `@neusym/contract-a2a-transport`), the `a2a.delegate` tool name, `A2A_*` error codes, event constants, and reusable contract verification cases (`buildA2aContractCases`) used by `a2a@1` providers, `@neusym/cli`, and `@neusym/server`.
