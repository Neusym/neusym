# @neusym/contract-tools

Tool registration and mediated execution gateway 

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-tools@0.1.0` |
| **Port** | `tools@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | — |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Owned Extension Points

| Point | Phases | Requires Authority | Description |
|---|---|---|---|
| `action.authorize` | `guard`: `precheck` → `budget` → `taint` → `tenant` → `policy` → `approval` → `authority` → `validate` | `execute` | Two-phase authorization guards evaluated before any tool/action execution. |
| `action.execute` | `intercept`: `observe` → `replay` → `mode-gate` → `journal` → `resilience` | No | Ordered middleware intercepts wrapping authorized tool/action execution, outermost first: observe (sees what the whole chain returned), replay (answers a call from a recording), mode-gate (answers or refuses side effects outside live mode), journal, resilience. |

## Owned Events

| Event Type | Publisher | Description |
|---|---|---|
| `action.completed` | Kit provider | Emitted when a tool/action invocation ends, whatever its outcome (ok, invalid_args, denied, require_approval, quarantined or error), with the deciding guard and code. |
