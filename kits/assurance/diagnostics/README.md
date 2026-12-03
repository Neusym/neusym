# @neusym/kit-diagnostics

Run and session diagnostics projection (`diagnostics@1`), structured failure/refusal/cost reporting, person/scorer feedback recording, and typed defect taxonomy + run defect tagging. With `autoDefectRules.enabled: true`, it also tags defects on live, non-eval runs automatically: on a configured halt code (`haltCodes`), `convergence.stalled`, a guard refusal code repeated `guardRefusalThreshold` times in one run, a rejected independent review (`onReviewRejected`; the reviewed task's latest run, or for an action or artifact review the requesting task's run, never the reviewer's), and a failed saga compensation (`onSagaCompensationFailed`). A rule defines its defect (id, title, default severity and owner layer) only when no definition with that id exists, so a definition an operator retuned with `registerDefectDefinition` keeps its severity, owner layer, description and remediation target. Every tag publishes `defect.tagged` and `defect.recorded`, the latter with `synthesized: true` for automatic tags. An automatic tag is recorded under source `verifier`, and its stored record (what `listRunDefects` returns) also carries `synthesized: true`, so a reader can tell a heuristic tag from a verified one.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `diagnostics` |
| **Package** | `@neusym/kit-diagnostics@0.1.0` |
| **Section** | `assurance` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | `diagnostics@1` |
| **Requires Ports** | — |
| **Optional Ports** | `redactor@1` |

## Events

- **Publishes:** `feedback.recorded`, `defect.tagged`, `defect.recorded`
- **Listens:** `action.completed`, `agent.tool_called`, `convergence.stalled`, `guard.refused`, `intake.accepted`, `intake.rejected`, `model.called`, `review.completed`, `saga.compensation_failed`, `task.changed`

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
| `autoDefectRules` | `object` | — | No | — |

## Workspace Wiring

```yaml
level: review
kits:
  - "@neusym/kit-diagnostics@0.1.0"
```
