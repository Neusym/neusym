# @neusym/kit-planner

Multi-step finite DAG and continuous monitoring plan coordinator (`planner@1`) supporting step dependencies, bounded parallel dispatch, `forEach` fan-out, step retries with bounded replanning, stale-plan halting on `goal.revised`, and `planner.create_plan` / `planner.revise_plan` tools.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `planner` |
| **Package** | `@neusym/kit-planner@0.1.0` |
| **Section** | `tasks` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `draft` |
| **Provides Ports** | `planner@1` |
| **Requires Ports** | `goals@1`, `tasks@1`, `budget@1`, `scheduler@1` |
| **Optional Ports** | `tools@1`, `artifacts@1`, `redactor@1`, `convergence@1`, `constraints@1`, `blackboard@1` |

## Extension Points

| Point | Kind | Stage | Phase | Optional |
|---|---|---|---|---|
| `context.build` | `collect` | `active-plan` | `plan` | Yes |
| `harness.step` | `guard` | `plan-progress` | `plan` | Yes |

## Events

- **Publishes:** `plan.step_failed`, `plan.completed`, `plan.budget_exhausted`
- **Listens:** `goal.revised`, `goal.status_changed`, `task.changed`, `signal.resolved`, `kill_switch.changed`

## Owned State & Collections

- **Owns:** `plan`, `plan_goal_claim`

| Collection | Indexes |
|---|---|
| `plans` | `by_goal` (`goalId`), `by_status` (`status`) |
| `plan_goal_claims` | — |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `maxSubtasksPerGoal` | `integer` | `12` | No | *(min: 0)* |
| `defaultCheckIntervalMs` | `integer` | `60000` | No | *(min: 1000)* |
| `maxParallelSteps` | `integer` | `1` | No | Maximum number of independent DAG steps a finite plan may run concurrently. *(min: 1)* |
| `allowModelProcedureInput` | `boolean` | `false` | No | Whether model-invoked planner.create_plan and planner.revise_plan tool calls may supply step procedureInput. |
| `allowModelPriority` | `boolean` | `false` | No | Whether planner tool calls a model may have chosen can set a plan's or a step's priority or urgency (refused with PLAN_PRIORITY_FORBIDDEN otherwise); a call no model chose always can. |
| `noRetryCodes` | `string[]` | the setup codes listed below | No | Task failure codes a step is neither retried nor replanned for: they come from how the environment is set up, not from the step's work (see "Failures no retry can fix"). |

## Step Outputs, Step Criteria and Retries

A finite plan can run a build → verify → retry loop by itself:

```json
{ "id": "verify", "dependsOn": ["build"], "workerRole": "verifier",
  "procedureInput": {
    "archiveArtifactId": { "$fromStep": "build", "select": "artifactId", "contentType": "application/vnd.neusym.tree-delta+json" },
    "command": "node", "args": ["--test"] },
  "acceptanceCriteria": [{ "id": "tests-pass", "description": "tests pass", "requiredEvidenceFields": [{ "path": "passed", "equals": true }] }],
  "retry": { "maxAttempts": 3, "rerun": ["build"] } }
```

- **Step outputs.** A `{ "$fromStep", "select" }` value anywhere in `procedureInput` is replaced when the step starts:
  `taskId` or `runId` of the named step's latest task, `structuredField` (the value at `path` in that task's
  `structuredOutput`), or (`artifactId`, with `artifacts@1`) that task's newest artifact matching `contentType` /
  `kind` / `key`. It must name a step this one depends on, directly or not (`INVALID_STEP_REFERENCE` otherwise). A reference that finds nothing fails the step with `STEP_REFERENCE_UNRESOLVED`.
  A `structuredField` copied from a step whose run was tainted gives the new task an `input_taint` marker, so its
  executor runs it tainted (a model-free tool call included). `taskId`, `runId` and `artifactId` are platform ids
  and carry no taint: a tool that opens the artifact sees that artifact's own trust flag.
- **A step's own previous attempt.** `{ "$fromStep": "<this step's id>", "attempt": "previous", "select", ...,
  "orElse": ... }` reads the step's own previous attempt instead of another step: a step rerun by a later step's retry
  can start from its last attempt's work (`select: "artifactId"` of its session archive) rather than from scratch. The
  first attempt, or a previous task that left nothing matching, gets `orElse`: a plain value, or a reference to a step
  this one depends on. For a fan-out shard the previous attempt is the same shard's. It is the only reference that may
  name the step itself; `orElse` is required with it and allowed nowhere else, and cannot itself read a previous
  attempt. Taint follows the `select` as above.
- **Step criteria.** `acceptanceCriteria` go onto the step's task (`tasks@1` `TaskAcceptanceCriterion`) and are checked
  on top of the goal's, so a verification step can require trusted evidence its build step does not have.
- **Retries.** When a step with `retry` does not complete and has attempts left, it and the steps in `rerun` (which it
  must depend on), plus every step between them, go back to `pending` instead of the plan pausing. Their next tasks get
  the failure as an untrusted `plan.retry` context item. Every attempt is a new subtask (`maxSubtasksPerGoal` counts it).
  A `rerun` naming a `forEach` step that was expanded reruns all its shards (the failure does not say which one is at
  fault) and the steps between them and the failed step, such as the one that gathered their outputs; an empty fan-out
  stays completed. A plan whose retry would rerun a `forEach` step together with the step it reads its list from is
  refused (`INVALID_STEP_RETRY`): that source could return another list, and the shards already made would run stale
  elements.
  The trusted `active-plan` item shows only a step's failure facts (step, task, attempt, status, halt code); the halt
  reason and diagnostic excerpt, which can quote a failed run's output, travel in a separate untrusted item.
  With `convergence@1` bound, a repeated failure fingerprint stops the retries and the plan pauses with
  `PLAN_STEP_STALLED`. Out of attempts, the step fails and the plan pauses with `PLAN_STEP_FAILED` as before, unless the
  step sets `onExhausted: "replan"` (or `retry.onExhausted`).
- **Replanning.** With `onExhausted: "replan"`, a failed step that leaves nothing else to run starts a replan task
  (`<planId>-replan-<n>`, under the plan's optional `replanAgentDefId` / `replanWorkerRole`) carrying an untrusted
  `plan.replan` context item with the failure and the frozen and mandatory step ids. If that task completes with
  `structuredOutput.steps`, the plan is revised with them (frozen steps kept); otherwise the plan pauses with
  `PLAN_STEP_FAILED`. `createPlan({ maxReplans })` bounds this (0 to 2, default 2), and each replan task counts toward
  `maxSubtasksPerGoal`.
- **Fan-out.** A step with `forEach: { "$fromStep", "path", "maxItems"?, "itemVar"? }` (naming a step it depends on,
  directly or not; `INVALID_STEP_FOREACH` otherwise) is expanded when it becomes ready into one shard step per element
  of the array at `path` in that step's `structuredOutput` (at most 32): `<stepId>__item_<i>`, each with `procedureInput[itemVar]` and `[itemVar]Index`
  (`itemVar` defaults to `item`). The element is an upstream task's output, so a shard's task gets it as an untrusted
  `plan.step_context` item (`plan-item:<stepId>`), never inside its prompt. Steps that depended on it wait for every shard. A missing or non-array value fails the
  step with `STEP_REFERENCE_UNRESOLVED`; an empty array completes it.
  The element in `procedureInput` is copied whole: a `$fromStep` inside it is data, never a reference, and the shard's
  task carries the input-taint marker of the step it came from when that step's run was tainted, as a `structuredField`
  reference does. `itemVar: "lease"` gives each shard the path lease its element names (`{ resourceScope, paths, ... }`);
  since `createPlan` never saw those paths, a shard whose lease breaks a `split_rule` fails its step with
  `PLAN_SPLIT_RULE_VIOLATION` when dispatched. With `forEach.contextOnly: true` the element reaches the shard only as the
  context item. The `planner.create_plan` / `planner.revise_plan` tools set it on every fan-out a model writes while
  `allowModelProcedureInput` is off, since `itemVar` would otherwise let the model choose executor inputs (a lease, a
  session source).
- **Fan-in.** Once a `forEach` step is expanded, a `$fromStep` naming it (in `procedureInput` or `contextFromSteps`) gathers
  its shards in element order: a `procedureInput` reference resolves to a list with one value per shard (for example
  every shard's session archive id, for `sandbox.integrate_archives`), and a `contextFromSteps` entry adds one item per
  shard. A fan-out over an empty array resolves to an empty list (and adds no context item).
- **Budget and kill switch.** When the goal's budget scope is spent or the tenant kill switch is on and nothing of the
  plan is running, the plan pauses with `PLAN_BUDGET_BLOCKED` and publishes `plan.budget_exhausted` (with that
  `haltCode`) rather than waiting unseen. Turning the kill switch off resumes such plans whose budget allows;
  otherwise resume one with `setPlanStatus(..., 'active')` after raising its budget.
- **Priority.** `createPlan({ priority, urgency })` (`0..100`; `low`, `normal`, `high`, `critical`) gives every task the
  planner creates for the plan (its steps, fan-out shards, replan and check tasks) that priority and urgency; a step's
  own `priority` and `urgency` override them. A worker pool leases by priority, then age, so a more urgent plan's
  waiting work goes first; a plan without them keeps first-in, first-out order. Which work runs first is the
  operator's call: a `planner.create_plan` or `planner.revise_plan` call a model may have chosen (and a replan's
  steps) cannot set them unless `allowModelPriority` is on (`PLAN_PRIORITY_FORBIDDEN`).
- **Failures no retry can fix.** A step whose task fails with one of `noRetryCodes` (by default: an image missing
  or not allowed, a wrong session source or runner workspace, an unknown CLI adapter, a model or effort the agent
  cannot be set to, mounts a task may not ask for, a
  procedure tool not configured, a step requeued to its limit) is neither retried nor replanned: its retry would rerun
  the steps before it (a verify step reruns the build) and fail the same way. It fails with that `failureCode`, which
  `plan.step_failed` carries, and the plan pauses with `PLAN_STEP_FAILED` until someone fixes the cause.
- **Long plans and the event depth limit.** A finite plan keeps its place in its event chain (`chainAnchorId`, an
  anchor from `handles.eventChains` with a budget of `maxSubtasksPerGoal` + replans + 4): its step and replan tasks are
  created one hop below it, not one hop below the step before, so a plan of any length stays within the kernel's
  `maxEventDepth`. If a plan's work still meets the limit (a step whose own work runs deeper than it, a plan made before
  plans kept their place, or a planner in a worker isolate, which has no `eventChains`), the delivery that met it does
  not fail on every retry: the plan pauses with `PLAN_EVENT_DEPTH_EXCEEDED`, published as `plan.budget_exhausted` when
  the kernel lets that event through, and `setPlanStatus(..., 'active')` continues it from the caller's context.
- **Continuous plans run for as long as their goal.** Each check follows the timer before it. The first timer is set
  from the plan's place in its event chain, and each later one `continues` the last (`lastTimerId`), so the hundredth
  check starts as deep as the second. Before, each check started deeper than the one before, and a plan run by workers
  stopped after three checks, still `active`; pause and resume such a plan once to start it again.
- **Step context.** A step's `contextFromSteps` entries (`{ "$fromStep", "select", "path"?, "label"?, "maxChars"? }`)
  give its task untrusted `plan.step_context` items from completed steps: the output, the structured output, one field
  of it, an artifact id (`artifactId`), or an artifact's text (`artifactContent`: the step's newest text or JSON
  artifact matching `contentType`, `kind` and `key`, redacted; a binary artifact or an archive never matches). Each item holds at most `maxChars` characters (256 to 320,000; 4,000 when unset); a longer
  value is cut, and JSON becomes a `_truncated` preview. A fan-in brings one such item per shard.
- **Typed step output.** A step's `outputSchema` (a JSON Schema the tasks kit can enforce) becomes its task's
  `outputSchema`, and its fan-out shards' too: the executor asks for a structured output of that shape (a CLI agent
  ends its reply with the JSON value), the task completes only with a matching one (`OUTPUT_SCHEMA_INVALID`
  otherwise), and a later step reads its fields with `select: "structuredField"`. A schema the tasks kit could not
  enforce is refused with the plan (`INVALID_PLAN`). A model's planner tool call may set it: it only narrows what
  the step's task can complete with.
- **Independent branches.** `createPlan({ continueOnStepFailure: true })`: a failed step blocks only the steps that
  depend on it; the rest of the plan keeps running, and it pauses with `PLAN_STEP_FAILED` once nothing else can run.
  Without it, a failed step stops every new dispatch.
- **One open plan per goal.** `createPlan` refuses a goal that has an `active` or `paused` plan with
  `PLAN_ALREADY_EXISTS`, and commits the new plan together with the goal's `plan_goal_claims` document against the
  version it read first, so of two concurrent calls (parallel `planner.create_plan` tool calls) only one opens a
  plan and dispatches tasks; the other gets `PLAN_ALREADY_EXISTS`.
- **Goal status.** The planner starts no work for a goal that is not `active` (paused or achieved). On
  `goal.status_changed` it reads the goal's current status: when the goal is `active` again (resumed or reopened),
  each active, current plan picks up where it stopped (a finite plan dispatches its ready steps; a continuous plan
  runs the check that came due meanwhile, unless its next check timer is still waiting); when the goal is
  `cancelled`, each open plan is cancelled like `setPlanStatus(..., 'cancelled')`, halting its running step tasks
  with `PLAN_CANCELLED`. A change made from a live sandbox trial task moves no plan.

## Workspace Wiring

```yaml
level: draft
kits:
  - "@neusym/kit-planner@0.1.0"
```
