# @nsym/contract-delegation

Guarded child-task delegation, shared budget scope inheritance, wait/resume wakeups, and named-arbiter dispute resolution.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@nsym/contract-delegation@0.1.0` |
| **Port** | `delegation@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | — |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Owned Extension Points

| Point | Phases | Requires Authority | Description |
|---|---|---|---|
| `delegation.spawn` | `guard`: `budget` → `policy` | `true` | Guards checked before spawning a delegated sub-task. |
