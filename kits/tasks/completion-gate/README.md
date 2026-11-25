# @nsym/kit-completion-gate

Authority kit for `task.complete` verifying computed evidence observations, trusted JSON evidence field predicates, goal status/criteria, and zero unresolved `operations@1` records before task completion.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `completion-gate` |
| **Package** | `@nsym/kit-completion-gate@0.1.0` |
| **Section** | `tasks` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `draft` |
| **Provides Ports** | — |
| **Requires Ports** | `goals@1` |
| **Optional Ports** | `artifacts@1`, `operations@1` |
| **Authority For** | `task.complete` |

## Extension Points


| Point | Kind | Stage | Phase | Optional |
|---|---|---|---|---|
| `task.complete` | `guard` | `evidence-check` | `authority` | No |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `requireEvidenceArtifacts` | `boolean` | `true` | No | — |

## Task Criteria

Besides its goal's `acceptanceCriteria` (`GOAL_CRITERIA_UNMET`), a task's own `acceptanceCriteria` (`tasks@1`
`TaskAcceptanceCriterion`, set at creation, for example by a planner step) must hold, or completion is refused with
`TASK_CRITERIA_UNMET`. They are evaluated the same way: evidence counts and kinds, and `requiredEvidenceFields`
checked against trusted JSON evidence artifacts of the task.

## Workspace Wiring

```yaml
level: draft
kits:
  - "@nsym/kit-completion-gate@0.1.0"
```
