# @nsym/contract-budget

Per-scope step, action, token and cost limits, reservations for model calls in flight, and a kill switch.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@nsym/contract-budget@0.1.0` |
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
| `kill_switch.changed` | Kit provider | Emitted when the tenant kill switch is toggled. |
