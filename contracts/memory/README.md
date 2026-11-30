# @neusym/contract-memory

Long-term tenant- and actor-scoped memory claims (fact, episode, preference), admitted as candidates through memory.admit (Z14).

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-memory@0.1.0` |
| **Port** | `memory@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | `Z14` |
| **Capabilities** | — |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Owned Extension Points

| Point | Phases | Requires Authority | Description |
|---|---|---|---|
| `memory.admit` | `guard`: `schema` → `validate` | No | Guards checked before admitting a claim into long-term memory. |

## Owned Events

| Event Type | Publisher | Description |
|---|---|---|
| `memory.changed` | Kit provider | Emitted when a memory claim is added, updated, verified, or invalidated. |
