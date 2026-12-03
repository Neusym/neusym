# @neusym/kit-working-state

Provides `working-state@1`, storing an external working-state ledger per scope (`known`, `tried`, `next`, `never`, plus operator-pinned `operatorGoalSummary` and `fence`). Injects fresh state into `context.build` at `phase: "plan"` with taint separation between the operator frame and model-written ledger entries.

The ledger is untrusted (`modelWritten`, sticky) once any update touches it that its caller did not vouch for: `updateState` counts as untrusted unless it passes `fromModel: false`, which only an operator's own edit does (the server's `POST /working-states/:scopeId`). The `working_state.update` tool, convergence's dead-end mirror and this kit's own record of a failed task (whose halt code is free text) all write untrusted. Called from a task, `working_state.update` writes only that task's own ledgers (its goal's, the default, its `scopeId`'s or its id's); any other `scopeId` is refused with `WORKING_STATE_SCOPE_FORBIDDEN`, so an agent cannot taint another goal's ledger.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `working-state` |
| **Package** | `@neusym/kit-working-state@0.1.0` |
| **Section** | `runtime` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | `working-state@1` |
| **Requires Ports** | `tasks@1` |
| **Optional Ports** | `tools@1`, `redactor@1` |

## Extension Points

| Point | Kind | Stage | Phase | Optional |
|---|---|---|---|---|
| `context.build` | `collect` | `working-state` | `plan` | Yes |

## Events

- **Publishes:** —
- **Listens:** `task.changed`

## Owned State & Collections

- **Owns:** `working_state`

| Collection | Indexes |
|---|---|
| `working_states` | `by_scope` (`scopeId`), `by_goal` (`goalId`), `by_tenant` (`tenantId`) |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `maxEntries` | `integer` | `32` | No | Maximum entries per working-state list. A full tried or known list drops its oldest entry to make room, next keeps its first entries, and an update adding never rules beyond it is refused (WORKING_STATE_FULL), since a rule is never dropped. *(min: 1, max: 200)* |
| `maxCharsPerEntry` | `integer` | `300` | No | Maximum characters kept per working-state entry string after redaction. *(min: 32, max: 2000)* |
| `autoRecordTaskFailures` | `boolean` | `true` | No | When true, terminal task failures/halts automatically append a tried entry if a working-state ledger exists for the scope. |

## Workspace Wiring

```yaml
level: review
kits:
  - "@neusym/kit-working-state@0.1.0"
```
