# @neusym/kit-delegation

Multi-agent task delegation kit (`delegation@1`) providing record-first fan-out batches, `all`/`any` barriers, shared parent budget scope inheritance, named-arbiter disputes with optional scheduler timeouts (a dispute `expiresAtMs` that `scheduler@1` cannot schedule refuses the dispute with `DELEGATION_TIMEOUT_UNSCHEDULABLE`, so a parked task never waits on an expiry nothing fires), and `delegation.*` wait/resume tools. A wait can carry a deadline (`awaitDelegations` / `delegation.await` / `delegation.delegate` `timeoutMs`, or the `defaultWaitTimeoutMs` config): when it passes with children still running, they are halted with `DELEGATION_WAIT_TIMED_OUT`, their delegations fail, the wait resolves and `delegation.barrier_timed_out` is emitted once. A deadline needs `scheduler@1`; without it the wait is refused with `DELEGATION_TIMEOUT_UNSCHEDULABLE` and nothing is recorded. When a parent task is halted, fails or is blocked, its children still running are halted with `DELEGATION_PARENT_ENDED` (and theirs in turn), so they stop spending the shared budget scope; a parent that completes leaves its children running.

Taint never stops at a delegation. A tainted parent (its run's checkpoint, or the `tainted` flag of the tool call that delegates) marks every child with a `delegation_taint` input-taint item, so each executor starts the child tainted, including `procedure-executor`, whose tool arguments are the `procedureInput` the parent wrote. A tainted caller's `procedureInput` is refused outright with `TAINTED_DELEGATION_FORBIDDEN` unless the item's worker role is in `taintedProcedureInputRoles`. Context items a model passes on `delegation.start_many` are its own output: they get the `delegation:caller` source, which no executor reads as instructions.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `delegation` |
| **Package** | `@neusym/kit-delegation@0.1.0` |
| **Section** | `collaboration` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | `delegation@1` |
| **Requires Ports** | `tasks@1`, `budget@1` |
| **Optional Ports** | `tools@1`, `scheduler@1` |

## Extension Points

- **Runs:** `delegation.spawn`

## Events

- **Publishes:** `signal.resolved`, `delegation.dispute_opened`, `delegation.barrier_timed_out`
- **Listens:** `task.changed`, `signal.resolved`

## Owned State & Collections

- **Owns:** `delegation_record`, `delegation_dispute`, `delegation_batch`, `delegation_barrier`

| Collection | Indexes |
|---|---|
| `delegation_records` | `by_parent` (`parentTaskId`), `by_child` (`childTaskId`) |
| `delegation_disputes` | `by_task` (`taskId`), `by_status` (`status`) |
| `delegation_batches` | `by_parent` (`parentTaskId`) |
| `delegation_barriers` | `by_parent` (`parentTaskId`) |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `maxDepth` | `integer` | `2` | No | *(min: 0)* |
| `defaultArbiterId` | `string` | — | No | *(minLength: 1)* |
| `maxBatchSize` | `integer` | `8` | No | *(min: 1, max: 32)* |
| `defaultWaitTimeoutMs` | `integer` | — | No | Deadline (ms) of every delegation wait that sets no timeoutMs; children still running then are halted. Requires scheduler@1. *(min: 1)* |
| `taintedProcedureInputRoles` | `array` | `[]` | No | Worker roles a tainted caller may still hand a procedureInput through delegation.start / delegation.start_many. Every other tainted call that carries a procedureInput is refused (TAINTED_DELEGATION_FORBIDDEN). The child task stays tainted either way. |

## Workspace Wiring

```yaml
level: review
kits:
  - "@neusym/kit-delegation@0.1.0"
```
