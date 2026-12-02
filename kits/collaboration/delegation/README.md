# @neusym/kit-delegation

Multi-agent task delegation kit (`delegation@1`) providing record-first fan-out batches, `all`/`any` barriers, shared parent budget scope inheritance, named-arbiter disputes with optional scheduler timeouts (a dispute `expiresAtMs` that `scheduler@1` cannot schedule refuses the dispute with `DELEGATION_TIMEOUT_UNSCHEDULABLE`, so a parked task never waits on an expiry nothing fires), and `delegation.*` wait/resume tools. A wait can carry a deadline (`awaitDelegations` / `delegation.await` / `delegation.delegate` `timeoutMs`, or the `defaultWaitTimeoutMs` config): when it passes with children still running, they are halted with `DELEGATION_WAIT_TIMED_OUT`, their delegations fail, the wait resolves and `delegation.barrier_timed_out` is emitted once. A deadline needs `scheduler@1`; without it the wait is refused with `DELEGATION_TIMEOUT_UNSCHEDULABLE` and nothing is recorded. When a parent task is halted, fails or is blocked, its children still running are halted with `DELEGATION_PARENT_ENDED` (and theirs in turn), so they stop spending the shared budget scope; a parent that completes leaves its children running.

Taint never stops at a delegation. A tainted parent (its run's checkpoint, or the `tainted` flag of the tool call that delegates) marks every child with a `delegation_taint` input-taint item, so each executor starts the child tainted, including `procedure-executor`, whose tool arguments are the `procedureInput` the parent wrote. A tainted caller's `procedureInput` is refused outright with `TAINTED_DELEGATION_FORBIDDEN` unless the item's worker role is in `taintedProcedureInputRoles`. Context items a model passes on `delegation.start_many` are its own output: they get the `delegation:caller` source, which no executor reads as instructions.

**Isolated readers (Reader/Actor).** `spawn` / `spawnBatch` with `isolatedReader: true` start a child whose non-read calls the kit's `isolated-reader` guard refuses on `action.authorize` (`READER_WRITE_FORBIDDEN`), as it does for anything the child delegates. The `extractors` config turns this into ready tools: each entry (`name`, `description`, `prompt` with `{{field}}` placeholders, `inputSchema`, bounded `outputSchema`, optional `agentDefId`) registers a `read` tool declaring `declassifies: { outputSchema }`. A call parks the caller on the reader like `delegation.delegate`; the same call made again answers with the reader's structured output once it is checked (`READER_OUTPUT_INVALID`, `READER_FAILED` otherwise). An unsafe `outputSchema` stops the workspace at boot. Name the extractor in `tool-gateway`'s `declassificationAllowlist` for its output to reach a clean caller declassified.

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

| Point | Kind | Stage | Phase | Optional |
|---|---|---|---|---|
| `action.authorize` | `guard` | `isolated-reader` | `policy` | Yes |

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
| `extractors` | `object[]` | `[]` | No | Operator-defined Reader/Actor extractor tools. Each registers a read tool that delegates to an isolated reader child (read-only, its writes refused) with the extractor's outputSchema, and returns the reader's structured output. With the tool name in tool-gateway's declassificationAllowlist, output that passes the schema reaches the clean caller declassified. |

## Workspace Wiring

```yaml
level: review
kits:
  - "@neusym/kit-delegation@0.1.0"
```
