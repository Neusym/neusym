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
| **Optional Ports** | `tools@1` |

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

## Workspace Wiring

```yaml
level: draft
kits:
  - "@nsym/kit-planner@0.1.0"
```
