# @nsym/kit-planner

Multi-step finite DAG and continuous monitoring plan coordinator (`planner@1`) supporting step dependencies, bounded parallel dispatch, stale-plan halting on `goal.revised`, and `planner.create_plan` / `planner.revise_plan` tools.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `planner` |
| **Package** | `@nsym/kit-planner@0.1.0` |
| **Section** | `tasks` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `draft` |
| **Provides Ports** | `planner@1` |
| **Requires Ports** | `goals@1`, `tasks@1`, `budget@1`, `scheduler@1` |
| **Optional Ports** | `tools@1`, `artifacts@1` |

## Extension Points


| Point | Kind | Stage | Phase | Optional |
|---|---|---|---|---|
| `context.build` | `collect` | `active-plan` | `plan` | Yes |
| `harness.step` | `guard` | `plan-progress` | `plan` | No |

## Events

- **Publishes:** —
- **Listens:** `goal.revised`, `task.changed`, `signal.resolved`

## Owned State & Collections

- **Owns:** `plan`

| Collection | Indexes |
|---|---|
| `plans` | `by_goal` (`goalId`), `by_status` (`status`) |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `maxSubtasksPerGoal` | `integer` | `12` | No | *(min: 0)* |
| `defaultCheckIntervalMs` | `integer` | `60000` | No | *(min: 1000)* |
| `maxParallelSteps` | `integer` | `1` | No | Maximum number of independent DAG steps a finite plan may run concurrently. *(min: 1)* |
| `allowModelProcedureInput` | `boolean` | `false` | No | Whether model-invoked `planner.create_plan` / `planner.revise_plan` calls may supply step `procedureInput` (otherwise `PLAN_PROCEDURE_INPUT_FORBIDDEN`; a model revision keeps each step id's existing input). |

## Step Outputs, Step Criteria and Retries

A finite plan can run a build → verify → retry loop by itself:

```json
{ "id": "verify", "dependsOn": ["build"], "workerRole": "verifier",
  "procedureInput": {
    "archiveArtifactId": { "$fromStep": "build", "select": "artifactId", "contentType": "application/vnd.nsym.tree-delta+json" },
    "command": "node", "args": ["--test"] },
  "acceptanceCriteria": [{ "id": "tests-pass", "description": "tests pass", "requiredEvidenceFields": [{ "path": "passed", "equals": true }] }],
  "retry": { "maxAttempts": 3, "rerun": ["build"] } }
```

- **Step outputs.** A `{ "$fromStep", "select" }` value anywhere in `procedureInput` is replaced when the step starts:
  `taskId` or `runId` of the named step's latest task, or (`artifactId`, with `artifacts@1`) that task's newest artifact
  matching `contentType` / `kind` / `key`. It must name a step this one depends on, directly or not
  (`INVALID_STEP_REFERENCE` otherwise). A reference that finds nothing fails the step with `STEP_REFERENCE_UNRESOLVED`.
- **Step criteria.** `acceptanceCriteria` go onto the step's task (`tasks@1` `TaskAcceptanceCriterion`) and are checked
  on top of the goal's, so a verification step can require trusted evidence its build step does not have.
- **Retries.** When a step with `retry` does not complete and has attempts left, it and the steps in `rerun` (which it
  must depend on) go back to `pending` instead of the plan pausing. Their next tasks get the failure as an untrusted
  `plan.retry` context item. Every attempt is a new subtask (`maxSubtasksPerGoal` counts it). Out of attempts, the step
  fails and the plan pauses with `PLAN_STEP_FAILED` as before.
- **Independent branches.** `createPlan({ continueOnStepFailure: true })`: a failed step blocks only the steps that
  depend on it; the rest of the plan keeps running, and it pauses with `PLAN_STEP_FAILED` once nothing else can run.
  Without it, a failed step stops every new dispatch.

## Workspace Wiring

```yaml
level: draft
kits:
  - "@nsym/kit-planner@0.1.0"
```
