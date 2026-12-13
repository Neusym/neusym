# @neusym/kit-independent-review

Provides `review@1`: runs 1–5 context-isolated reviewer tasks with zero producer conversation history, cryptographically bound to immutable target artifact digests and action arguments. Under the default `unanimous` quorum, unanimous approval auto-passes, unanimous rejection feeds findings back (and records convergence attempts when `convergence@1` is bound), and disagreement escalates to human arbiters (only the review's arbiter, its `arbiterId` or `defaultArbiterId`, may settle it with `resolveDisagreement`, and a review without one still needs a caller that names its actor; anyone else gets `REVIEW_ARBITER_MISMATCH`); the `majority` and `threshold` (`minApproveCount`) quorum modes settle on vote counts instead. With `reviewTimeoutMs` set and `scheduler@1` bound, a review still pending at its deadline becomes `timed_out` and escalates like a disagreement, `requireDistinctAgentDefs` refuses requests (`REVIEW_DIVERSITY_UNSATISFIED`) that cannot give each reviewer a distinct agent definition, and `requireDistinctModels` refuses them unless each reviewer runs on a model of its own, different from the producer's.

The `review.request` tool is how the agent whose work is under review asks for one, so it cannot weaken it: its `reviewerCount` can only raise `defaultReviewerCount`, and its `instructions` reach the reviewers as an untrusted `review_requester_notes` context item (`requesterNotes` on the port) while the review prompt stays the kit's own. Operators calling `requestReview` (CLI, HTTP) still set `instructions`, counts and quorum directly.

The tool's result stays a closed summary (status, each verdict, each finding's severity), so a clean caller is never tainted by reviewer text. When the review it waits on settles without approval (`rejected`, `disagreed` or `timed_out`), the tool first saves what the reviewers found on the task that asked: one untrusted `data` artifact per review, key `review-findings/<reviewId>`, JSON with each reviewer's verdict and findings (severity, summary, ref; most severe first), redacted when `redactor@1` is bound, at most 640 KiB (the least severe findings are left out past it). The settled result names it as `findingsArtifactId`, never its text. It is saved in the requesting task's run, so it exists before that task can end; a plan retry that reruns earlier steps then gives their new tasks the findings as untrusted `plan.retry` detail (the planner reads the failed task's newest `data` artifact). An approved review, and a review with no parent task, save none.

Reviewer tasks run under a review goal that asks no evidence of them (a verdict is their output), and that goal's id is the budget scope their model spend is charged to. Reviewers of a task's work get one review goal per budget scope of that work (`reviewerGoalIdFor` in `@neusym/contract-review`: `__independent_review__:<scope>`, where the scope is the parent task's goal, else its scope, else the task), recorded on the review as `reviewerGoalId`; a review with no parent task uses the shared `__independent_review__`. So a host can cap and read review spend per goal, for example per idea, by setting a budget on `reviewerGoalIdFor(goalId)` before any review runs.

By default a reviewer reads the work through the `artifacts.read` tool. `reviewerProcedureInput` becomes every reviewer task's `procedureInput`, so a reviewer run by a CLI executor can work in a checkout with the change applied (for `cli-executor`: `{ "session": { "baseDir": "...", "applyArchiveArtifactIds": ["..."] } }`). It decides what the reviewers see, so only trusted code sets it: a port caller, or a `review.request` call that no model chose (`ToolInvokeEnv.modelFree`, which `procedure-executor` sets) made from clean context. Any other call carrying it is refused with `REVIEWER_INPUT_FORBIDDEN`. The same holds for who reviews: `reviewerRole` and `reviewerAgentDefIds` name the reviewer tasks' worker role and agent definitions for one request (else the kit's `reviewerRole` and `reviewerAgentDefIds`), so one kit can send a document to one kind of reviewer and a change to another, each run by the worker pool that serves that role. The role is stored on the review (`reviewerRole`); neither is part of the binding. It is not part of the binding: the review approves only the bound subject, artifacts and arguments, and a reviewer task that cannot open its session fails like any other.

A review of an action is bound to the tool name, the digests of the archives its arguments name (`archiveArtifactId`, `archiveArtifactIds`, `artifactIds`, read by `actionArchiveArtifactIds` in `@neusym/contract-review`) and a hash of the exact arguments. This gate and `reversibility-gate` look reviews up the same way. A request that passes the call's `args` takes the archives from them when it lists none, and is refused (`INVALID_REVIEW_REQUEST`) when it lists others, because no call with those arguments could match it. Any change to the arguments, such as a new head revision, needs a new review.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `independent-review` |
| **Package** | `@neusym/kit-independent-review@0.1.0` |
| **Section** | `assurance` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `draft` |
| **Provides Ports** | `review@1` |
| **Requires Ports** | `tasks@1`, `artifacts@1` |
| **Optional Ports** | `delegation@1`, `notifier@1`, `tools@1`, `diagnostics@1`, `convergence@1`, `goals@1`, `scheduler@1`, `redactor@1` |

## Extension Points

| Point | Kind | Stage | Phase | Optional |
|---|---|---|---|---|
| `task.complete` | `guard` | `independent-review-gate` | `policy` | Yes |
| `action.authorize` | `guard` | `independent-review-gate` | `policy` | Yes |

## Events

- **Publishes:** `review.completed`, `review.disagreed`, `signal.resolved`
- **Listens:** `task.changed`, `signal.resolved`

## Owned State & Collections

- **Owns:** `review_request`

| Collection | Indexes |
|---|---|
| `review_requests` | `by_subject` (`subjectId`), `by_status` (`status`), `by_binding` (`bindingHash`), `by_tenant` (`tenantId`) |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `defaultReviewerCount` | `integer` | `2` | No | Default number of independent reviewer tasks spawned per review request (1-5). *(min: 1, max: 5)* |
| `quorumMode` | `"unanimous"` \| `"majority"` \| `"threshold"` | `"unanimous"` | No | Consensus mode across reviewer verdicts: unanimous, majority, or threshold. |
| `minApproveCount` | `integer` | — | No | Minimum approve verdicts required when quorumMode is threshold. *(min: 1, max: 5)* |
| `requireDistinctAgentDefs` | `boolean` | `false` | No | When true and reviewerCount > 1, refuses review requests unless each reviewer uses a distinct agentDefId. |
| `requireDistinctModels` | `boolean` | `false` | No | When true, every reviewer must run on a model no other reviewer and not the producer (the parent task) uses. With executor@1 agent definitions in this workspace it is checked when the review is requested (REVIEW_DIVERSITY_UNSATISFIED; a definition without a model counts as the shared default model). Without them (a model-free workspace) it is checked when the review settles, from the models the runs used (RunCheckpoint.usage.modelIds): an approval that fails it, or whose reviewer recorded no model, settles disagreed for a person. |
| `reviewTimeoutMs` | `integer` | `0` | No | Optional timeout in milliseconds after which pending reviews transition to timed_out and escalate. *(min: 0)* |
| `reviewerRole` | `string` | — | No | Optional workerRole assigned to spawned reviewer tasks. *(minLength: 1)* |
| `reviewerAgentDefIds` | `string[]` | — | No | Optional list of agentDefIds assigned round-robin across spawned reviewers. |
| `defaultArbiterId` | `string` | — | No | Optional arbiter actor id passed to delegation.raiseDispute on reviewer disagreement; a review that names no arbiter gets this one, and only the arbiter may resolve it. *(minLength: 1)* |
| `enforceOnTaskComplete` | `boolean` | `false` | No | When true, task.complete requires an approved independent review bound to the task's artifacts. |
| `requireReviewForTools` | `string[]` | `[]` | No | Tool names gated on action.authorize until an approved independent review exists for the exact bindingHash. |

## Workspace Wiring

```yaml
level: draft
kits:
  - "@neusym/kit-independent-review@0.1.0"
```
