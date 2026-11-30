# @neusym/contract-budget

Per-scope step, action, token and cost limits, reservations for model calls in flight, and a kill switch.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-budget@0.1.0` |
| **Port** | `budget@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | — |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Owned Events

| Event Type | Publisher | Description |
|---|---|---|
| `budget.exceeded` | Kit provider | Emitted when a scope crosses a configured budget limit. |
| `budget.threshold_reached` | Kit provider | Emitted once per scope/limit when usage crosses the configured warning threshold ratio before exhaustion. Payload: { scopeId, limitKind, ratio, used, limit }. |
| `kill_switch.changed` | Kit provider | Emitted when the tenant kill switch is toggled. |
