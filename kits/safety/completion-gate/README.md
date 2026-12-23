# @neusym/kit-completion-gate

Authority kit for `task.complete` verifying computed evidence observations, trusted JSON evidence field predicates, goal status/criteria, and zero unresolved `operations@1` records before task completion.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `completion-gate` |
| **Package** | `@neusym/kit-completion-gate@0.1.0` |
| **Section** | `safety` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `draft` |
| **Provides Ports** | — |
| **Requires Ports** | `goals@1` |
| **Optional Ports** | `artifacts@1`, `operations@1`, `constraints@1` |
| **Authority For** | `task.complete` |

## Extension Points

| Point | Kind | Stage | Phase | Optional |
|---|---|---|---|---|
| `task.complete` | `guard` | `evidence-check` | `authority` | No |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `requireEvidenceArtifacts` | `boolean` | `true` | No | — |
| `requireTrustedEvidence` | `boolean` | `false` | No | When true, only platform-vouched artifacts (trusted === true) satisfy requireEvidenceArtifacts, minEvidenceCount, and requiredEvidenceKinds for kind 'evidence'. |

## Task Criteria

Besides its goal's `acceptanceCriteria` (`GOAL_CRITERIA_UNMET`), a task's own `acceptanceCriteria` (`tasks@1`
`TaskAcceptanceCriterion`, set at creation, for example by a planner step) must hold, or completion is refused with
`TASK_CRITERIA_UNMET`. They are evaluated the same way: evidence counts and kinds, `requiredEvidenceFields`
checked against trusted JSON evidence artifacts of the task, and `requiredToolObservations` (a minimum count of `ok`
observations of a tool, optionally trusted only or after the last mutating tool). `ok` means the call ran, so to require
a check that passed, use both in one criterion and have the tool declare the field in its `dataContract.evidenceFields`:
an observation that itself reports another value (`passed: false`) does not count. A run that failed after the last edit
then keeps the task open, even next to the evidence of a run that passed before it. When `constraints@1` is bound, the
`checkSpec` of every matching `required_check` constraint is added to the task's criteria. An operator check is always
enforced: a task criterion that reuses its id is checked as well, never in its place.

## Workspace Wiring

```yaml
level: draft
kits:
  - "@neusym/kit-completion-gate@0.1.0"
```
