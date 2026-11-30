# @neusym/contract-tasks

Task & run state machine, checkpoints, and wait/signal wakeups.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-tasks@0.1.0` |
| **Port** | `tasks@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | — |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Owned Extension Points

| Point | Phases | Requires Authority | Description |
|---|---|---|---|
| `output.release` | `guard`: `secret-leak` → `taint` → `tenant-dlp` | No | Guards checked before releasing model output to callers. |
| `task.complete` | `guard`: `precheck` → `authority` → `policy` → `validate` | `draft` | Guards checked before a task transitions to completed. |

## Owned Events

| Event Type | Publisher | Description |
|---|---|---|
| `signal.resolved` | Kit provider | Emitted when an external wait signal (approval, timer, child task) resolves. |
| `task.changed` | Kit provider | Emitted when a task is created or transitions state. |
