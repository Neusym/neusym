# @nsym/contract-events

Events no port contract owns: those the kernel publishes itself ("publisher": "kernel"; no kit may publish them), and those whose publishing kit's port contract is not built yet (they move into it once it is).

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@nsym/contract-events@0.1.0` |
| **Kind** | `events` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | — |
| **Contract Suite** | No |

## Owned Events

| Event Type | Publisher | Description |
|---|---|---|
| `guard.refused` | `kernel` | Published by the kernel when a guard point run ends in deny or require_approval, at every point: point, decision, code and decidedBy (and tool and effect for action.authorize), never the reason text. |
