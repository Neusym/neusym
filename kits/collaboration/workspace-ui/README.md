# @neusym/kit-workspace-ui

Pure, zero-network operator projection kit (`workspace-ui@1`) rendering tenant snapshots, run views, waiting queues, and bounded breadth-first delegation task trees with optional artifact, lease, and defect enrichments. The waiting queue lists waiting tasks from the tasks port's status index (`listTasks`, up to 1,000), so a task parked on a delegation barrier or dispute stays listed however long it waits; only a tasks port without `listTasks` falls back to the 200 most recent `waiting` activity rows.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `workspace-ui` |
| **Package** | `@neusym/kit-workspace-ui@0.1.0` |
| **Section** | `collaboration` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | `workspace-ui@1` |
| **Requires Ports** | `tasks@1` |
| **Optional Ports** | `goals@1`, `approvals@1`, `operations@1`, `diagnostics@1`, `telemetry@1`, `proposals@1`, `releases@1`, `audit@1`, `delegation@1`, `artifacts@1`, `blackboard@1` |

## Events

- **Publishes:** —
- **Listens:** `task.changed`

## Owned State & Collections

- **Owns:** `ui_task_activity`

| Collection | Indexes |
|---|---|
| `ui_task_activity` | `by_tenant` (`tenantId`), `by_task` (`taskId`), `by_status` (`status`) |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `maxActivityPerTask` | `integer` | `20` | No | *(min: 1)* |

## Workspace Wiring

```yaml
level: review
kits:
  - "@neusym/kit-workspace-ui@0.1.0"
```
