# @nsym/kit-diagnostics

Run and session diagnostics projection (`diagnostics@1`), structured failure/refusal/cost reporting, person/scorer feedback recording, and typed defect taxonomy + run defect tagging.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `diagnostics` |
| **Package** | `@nsym/kit-diagnostics@0.1.0` |
| **Section** | `assurance` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | `diagnostics@1` |
| **Requires Ports** | — |
| **Optional Ports** | `secrets@1` |

## Events

- **Publishes:** `feedback.recorded`
- **Listens:** `action.completed`, `agent.tool_called`, `guard.refused`, `intake.accepted`, `intake.rejected`, `model.called`, `task.changed`

## Owned State & Collections

- **Owns:** `run_summary`, `feedback_record`, `session_summary`, `defect_definition`, `run_defect`

| Collection | Indexes |
|---|---|
| `run_summaries` | `by_kind` (`kind`), `by_task` (`taskId`) |
| `feedback_records` | `by_run` (`runId`) |
| `session_summaries` | `by_kind` (`kind`) |
| `defect_definitions` | `by_kind` (`kind`) |
| `run_defects` | `by_run` (`runId`), `by_defect` (`defectId`), `by_kind` (`kind`) |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `maxListedRuns` | `integer` | `50` | No | *(min: 1)* |
| `maxListedSessions` | `integer` | `50` | No | *(min: 1)* |

## Workspace Wiring

```yaml
level: review
kits:
  - "@nsym/kit-diagnostics@0.1.0"
```
