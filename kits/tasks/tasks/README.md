# @neusym/kit-tasks

Core task and run state machine (`tasks@1`) enforcing run fencing, actor ownership, single `output.release` + `task.complete` release gate, `evalTrial` level ceilings (`EVAL_TRIAL_LEVEL_DENIED`), role-creation allowlists (`allowedCreateRoles`), `signal.resolved` wakeups, and retention pruning.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `tasks` |
| **Package** | `@neusym/kit-tasks@0.1.0` |
| **Section** | `tasks` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | `tasks@1` |
| **Requires Ports** | — |
| **Optional Ports** | `executor@1`, `operations@1`, `redactor@1` |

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
| `tasks` | `by_status` (`status`), `by_wait_ref` (`waitingFor.ref`), `by_tenant` (`tenantId`), `by_goal` (`goalId`) |
| `runs` | `by_task` (`taskId`) |
| `signal_waits` | — |

`listTasks` reads one index newest-first (`by_status` with a status filter, else `by_goal` with a goal filter, else `by_tenant`) a page at a time from the `afterId` keyset cursor and stops once `limit` tasks (default 50, at most 200) match its other filters, so a call costs about one page rather than a scan of the tenant's tasks. The store rebuilds the new indexes for existing tasks when the workspace opens.

## Waiting

A task moved to `waiting` with `waitingFor` is queued again by a `signal.resolved` of the same kind and ref (naming the task, or no task), and one in `reconciling` by the outcome of its last open operation. The first time it parks it keeps its place in its event chain (`chain`, a kernel event chain anchor), and each wake continues one hop below that place, not below the event that woke it. So a task may wait on timers, reviews and work it started any number of times without its runs getting deeper; before, one run by workers stayed `waiting` for good after a few, at the kernel's event depth limit. The anchor allows 1,000 wakes; then the task keeps a new, deeper place, so one that wakes itself without end is still stopped. A task woken from a shallower place (a person's answer) goes on from there.

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `allowedCreateRoles` | `string[]` | `[]` | No | Worker roles callers may target via createTask(workerRole). Empty by default (unroled tasks only); "*" allows any valid role. |

## Workspace Wiring

```yaml
level: review
kits:
  - "@neusym/kit-tasks@0.1.0"
```
