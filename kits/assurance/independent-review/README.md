# @neusym/kit-independent-review

Provides `review@1`: runs 1–5 context-isolated reviewer tasks with zero producer conversation history, cryptographically bound to immutable target artifact digests and action arguments. Under the default `unanimous` quorum, unanimous approval auto-passes, unanimous rejection feeds findings back (and records convergence attempts when `convergence@1` is bound), and disagreement escalates to human arbiters (only the review's arbiter, its `arbiterId` or `defaultArbiterId`, may settle it with `resolveDisagreement`, and a review without one still needs a caller that names its actor; anyone else gets `REVIEW_ARBITER_MISMATCH`); the `majority` and `threshold` (`minApproveCount`) quorum modes settle on vote counts instead. With `reviewTimeoutMs` set and `scheduler@1` bound, a review still pending at its deadline becomes `timed_out` and escalates like a disagreement (or settles `rejected` under `onMissingVerdict: "reject"`), a reviewer whose task ends without a valid verdict is given a replacement task (`reviewerRetries`, see below), `requireDistinctAgentDefs` refuses requests (`REVIEW_DIVERSITY_UNSATISFIED`) that cannot give each reviewer a distinct agent definition, and `requireDistinctModels` refuses them unless each reviewer runs on a model of its own, different from the producer's.

The `review.request` tool is how the agent whose work is under review asks for one. A call or a completion held for a review is refused with the arguments to give the tool, or with where its review stands (`reviewGateReason` in `@neusym/contract-review`), and a request that names no `evidenceArtifactIds` gets the calling task's newest trusted evidence. The agent cannot weaken its review: its `reviewerCount` can only raise `defaultReviewerCount`, and its `instructions` reach the reviewers as an untrusted `review_requester_notes` context item (`requesterNotes` on the port) while the review prompt stays the kit's own. Operators calling `requestReview` (CLI, HTTP) still set `instructions`, counts and quorum directly.

The tool's result stays a closed summary (status, each verdict, each finding's severity), so a clean caller is never tainted by reviewer text. When the review it waits on settles without approval (`rejected`, `disagreed` or `timed_out`), the tool first saves what the reviewers found on the task that asked: one untrusted `data` artifact per review, key `review-findings/<reviewId>`, JSON with each reviewer's verdict and findings (severity, summary, ref; most severe first), redacted when `redactor@1` is bound, at most 640 KiB (the least severe findings are left out past it). The settled result names it as `findingsArtifactId`, never its text. It is saved in the requesting task's run, so it exists before that task can end; a plan retry that reruns earlier steps then gives their new tasks the findings as untrusted `plan.retry` detail (the planner reads the failed task's newest `data` artifact). An approved review, and a review with no parent task, save none.

Reviewer tasks run under a review goal that asks no evidence of them (a verdict is their output), and that goal's id is the budget scope their model spend is charged to. Reviewers of a task's work get one review goal per budget scope of that work (`reviewerGoalIdFor` in `@neusym/contract-review`: `__independent_review__:<scope>`, where the scope is the parent task's goal, else its scope, else the task), recorded on the review as `reviewerGoalId`; a review with no parent task uses the shared `__independent_review__`. So a host can cap and read review spend per goal, for example per idea, by setting a budget on `reviewerGoalIdFor(goalId)` before any review runs.

By default a reviewer reads the work through the `artifacts.read` tool. `reviewerProcedureInput` becomes every reviewer task's `procedureInput`, so a reviewer run by a CLI executor can work in a checkout with the change applied (for `cli-executor`: `{ "session": { "baseDir": "...", "applyArchiveArtifactIds": ["..."] } }`). It decides what the reviewers see, so only trusted code sets it: a port caller, or a `review.request` call that no model chose (`ToolInvokeEnv.modelFree`, which `procedure-executor` sets) made from clean context. Any other call carrying it is refused with `REVIEWER_INPUT_FORBIDDEN`. The same holds for who reviews: `reviewerRole` and `reviewerAgentDefIds` name the reviewer tasks' worker role and agent definitions for one request (else the kit's `reviewerRole` and `reviewerAgentDefIds`), so one kit can send a document to one kind of reviewer and a change to another, each run by the worker pool that serves that role. The role is stored on the review (`reviewerRole`); neither is part of the binding. It is not part of the binding: the review approves only the bound subject, artifacts and arguments, and a reviewer task that cannot open its session fails like any other.

A review of an action is bound to the tool name, the digests of the archives its arguments name (`archiveArtifactId`, `archiveArtifactIds`, `artifactIds`, read by `actionArchiveArtifactIds` in `@neusym/contract-review`) and a hash of the exact arguments. This gate and `reversibility-gate` look reviews up the same way. A request that passes the call's `args` takes the archives from them when it lists none, and is refused (`INVALID_REVIEW_REQUEST`) when it lists others, because no call with those arguments could match it. Any change to the arguments, such as a new head revision, needs a new review.

## The findings artifact

When a review the `review.request` tool waits on was not approved, the tool saves what the reviewers found as one untrusted `data` artifact on the task that asked (key `review-findings/<reviewId>`, redacted, at most 640 KiB, the least severe findings left out first), and its result carries only the artifact's id (`findingsArtifactId`) beside a closed summary of the verdicts. A plan retry hands it to the step it reruns. With `saveFindings: "always"`, an approved review is saved the same way (with empty lists when it has no finding), so the smaller notes reviewers attach to an approval are not lost: a later plan step takes them with `contextFromSteps: [{ "$fromStep": "<review step>", "select": "artifactContent", "kind": "data" }]` as untrusted text. There is never more than one per review.

## A reviewer that gives no verdict

A reviewer whose task ends without a valid verdict (an empty reply, a reply that is not a verdict, a run that failed or halted) is asked again: the kit creates a replacement task for the same reviewer, with the same prompt, context, procedure input, role, agent and goal (so its spend goes to the same review goal), under the predictable id `<reviewId>-r<n>-a<try>`, and waits for it. `reviewerRetries` (default 1, at most 3, 0 turns it off) says how many replacements a reviewer gets. The review's `reviewerTaskIds` always holds each reviewer's current task, and `failedReviewerTasks` lists every task that ended without a verdict, how it ended, and the task that replaced it. A valid verdict is never retried, whatever it says. A halt code in `noRetryHaltCodes` gets no replacement, because another try cannot help; by default: `BUDGET_*` (a spent budget), `KILL_SWITCH_ACTIVE`, `AGENT_DEF_NOT_FOUND`, and the setup failures the planner does not retry either (`RUNNER_IMAGE_UNAVAILABLE`, `RUNNER_IMAGE_NOT_ALLOWED`, `SESSION_SOURCE_INVALID`, `UNKNOWN_RUNNER_WORKSPACE`, `CLI_ADAPTER_NOT_FOUND`, `CLI_MODEL_NOT_SELECTABLE`, `CLI_EFFORT_NOT_SELECTABLE`, `CLI_SESSION_MOUNTS_NOT_ALLOWED`, `PROCEDURE_NOT_CONFIGURED`, `PROCEDURE_TOOL_NOT_FOUND`, `REQUEUE_LIMIT_EXCEEDED`).

A reviewer someone stopped (`neusym cancel`, `POST /tasks/:id/cancel`) gets no replacement, nor does one whose task another actor ended: a task acts for the actor whose context creates it, so the replacement would run with that actor's rights. Its verdict is recorded as missing.

When the replacements are used, the reviewer's missing verdict is recorded as `escalate`, with `noVerdict` (the status and halt code its last task ended with) and a finding that names the reviewer and its halt code. A missing verdict never counts towards an approval. What happens next is `onMissingVerdict`: `escalate` (the default) settles the review `disagreed` for a person or the arbiter, as before; `reject` settles it `rejected`, so nothing waits for a person and the step that asked for the review fails with the findings, which a plan's retry hands to the step it reruns. A review that reaches its quorum of approvals without that reviewer (`majority`, `threshold`) is approved in both modes; a split between valid verdicts still settles `disagreed`. With `reject`, a review that times out settles `rejected` too (the reviewers without a verdict get the halt code `INDEPENDENT_REVIEW_TIMED_OUT`). Both options, and `reviewerRetries`, come from the kit's config only, and are kept on the review when it is requested, so whichever process settles it follows the same rules; a request cannot set them. The findings artifact holds the final verdicts and, under `failedAttempts`, how each replaced task ended.

A replacement gets the full `reviewTimeoutMs` from when it is created, since the try before it gave nothing. When the deadline passes while a reviewer without a verdict is queued for a model provider's limit to reset (its task's `notBefore`), the deadline moves to that reset plus the full timeout, so a review never times out only because its reviewer waited for a limit. A deadline that moves gets a timer of its own (`review-timeout:<reviewId>@<dueAtMs>`); a timer that fires before the current deadline makes sure that deadline's timer is set (one already there is left as it is), so with `scheduler@1` bound a pending review with a deadline always has a timer that ends it. A request whose first timer cannot be set is refused.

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
| `requireDistinctModels` | `boolean` | `false` | No | When true, every reviewer must run on a model no other reviewer and not the producer (the parent task) uses. With executor@1 agent definitions in this workspace it is checked when the review is requested (REVIEW_DIVERSITY_UNSATISFIED; a definition without a model counts as the shared default model). Without them (a model-free workspace) it is checked when the review settles, from the models the runs used (RunCheckpoint.usage.modelIds): an approval that fails it, or whose reviewer recorded no model, settles disagreed for a person. Reviewers asked for by name are checked at both: the definitions their runs pinned must still name models of their own. |
| `reviewTimeoutMs` | `integer` | `0` | No | Optional timeout in milliseconds after which a pending review settles: timed_out for a person to decide, or rejected under onMissingVerdict "reject". A replacement reviewer gets the full timeout from when it is created, and a reviewer still queued for a model provider's limit to reset (its task's notBefore) when the deadline passes gets the full timeout from that reset. *(min: 0)* |
| `reviewerRetries` | `integer` | `1` | No | How many replacement tasks a reviewer gets when its task ends without a valid verdict (no reply, a reply that is not a verdict, a run that failed or halted), before the missing verdict is recorded. Each replacement has the same prompt, context, procedure input, role, agent and goal. 0 turns retries off. Taken from this config only, never from a request. *(min: 0, max: 3)* |
| `noRetryHaltCodes` | `string[]` | the codes listed under "A reviewer that gives no verdict" | No | Halt codes of a reviewer task that get no replacement, because another try cannot help: a spent budget, the kill switch, an unknown agent, and failures that come from how the environment is set up. An entry ending in * matches every code that starts with the text before it. A reviewer someone stopped (`TASK_CANCELLED`, `REVIEW_WITHDRAWN`) never gets one, whatever is listed. |
| `onMissingVerdict` | `"escalate"` \| `"reject"` | `"escalate"` | No | What a review settles to when a reviewer still has no valid verdict after its retries, or when it times out: escalate (disagreed or timed_out, for a person or the arbiter to decide) or reject (rejected, with a finding that names the reviewer and its halt code, so nothing waits for a person and the requesting step's retry gets the finding). A review that reaches its quorum of approvals without that reviewer is approved either way. Taken from this config only, never from a request. |
| `saveFindings` | `"unapproved"` \| `"always"` | `"unapproved"` | No | When the reviewers' findings are saved as an untrusted data artifact on the task that asked for the review (one per review, redacted and bounded, its id in the review tool's result): unapproved (a review that was not approved) or always (also an approved review, so the notes reviewers attach to an approval reach a later step through contextFromSteps; one with no finding is saved with empty lists). |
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
