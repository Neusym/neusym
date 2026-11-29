# @nsym/contract-planner

Multi-step plan decomposition and scheduled continuous-goal continuation.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@nsym/contract-planner@0.1.0` |
| **Port** | `planner@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | — |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Owned Events

| Event Type | Publisher | Description |
|---|---|---|
| `plan.step_failed` | Kit provider | Emitted when a finite plan step enters failed status. Payload: { planId, goalId, stepId, taskId?, failureCode? }. |
| `plan.completed` | Kit provider | Emitted when a finite plan completes all steps. Payload: { planId, goalId, stepsCount }. |
| `plan.budget_exhausted` | Kit provider | Emitted when a plan pauses because it exhausted its subtask budget limit. Payload: { planId, goalId, goalKind, subtasksCreated, maxSubtasksPerGoal }. |
