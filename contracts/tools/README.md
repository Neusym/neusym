# @neusym/contract-tools

Tool registration and mediated execution gateway (J4 tool + J9 effect + R1 data contracts).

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
| `action.authorize` | `guard`: `precheck` → `budget` → `taint` → `tenant` → `policy` → `authority` → `validate` | `execute` | Two-phase authorization guards evaluated before any tool/action execution. |
| `action.execute` | `intercept`: `gate` → `journal` → `resilience` | No | Ordered middleware intercepts wrapping authorized tool/action execution. |

## Owned Events

| Event Type | Publisher | Description |
|---|---|---|
| `action.completed` | Kit provider | Emitted when a tool/action invocation ends, whatever its outcome (ok, invalid_args, denied, require_approval, quarantined or error), with the deciding guard and code. |
