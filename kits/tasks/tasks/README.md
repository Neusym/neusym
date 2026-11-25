# @nsym/kit-tasks

Core task and run state machine (`tasks@1`) enforcing run fencing, actor ownership, single `output.release` + `task.complete` release gate, `evalTrial` level ceilings (`EVAL_TRIAL_LEVEL_DENIED`), role-creation allowlists (`allowedCreateRoles`), `signal.resolved` wakeups, and retention pruning.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `tasks` |
| **Package** | `@nsym/kit-tasks@0.1.0` |
| **Section** | `tasks` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | `tasks@1` |
| **Requires Ports** | — |
| **Optional Ports** | `executor@1`, `operations@1`, `secrets@1` |

## Extension Points

- **Runs:** `task.complete`, `output.release`

## Events

- **Publishes:** `task.changed`
- **Listens:** `signal.resolved`, `kill_switch.changed`, `budget.exceeded`, `operation.changed`
- **Delivery Policy:** `startAt: "latest"`

## Owned State & Collections

- **Owns:** `task`, `run`, `signal_wait`

| Collection | Indexes |
|---|---|
| `tasks` | `by_status` (`status`), `by_wait_ref` (`waitingFor.ref`) |
| `runs` | `by_task` (`taskId`) |
| `signal_waits` | — |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `allowedCreateRoles` | `string[]` | `[]` | No | Worker roles callers may target via createTask(workerRole). Empty by default (unroled tasks only); "*" allows any valid role. |

## Workspace Wiring

```yaml
level: review
kits:
  - "@nsym/kit-tasks@0.1.0"
```
