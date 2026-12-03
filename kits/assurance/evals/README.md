# @neusym/kit-evals

Replay and live metered sandbox trial evaluation kit (`evals@1`) supporting shadow playback against recorded tool calls (a call with no recording never reaches the live tool, unless `liveReadsOnMiss` lets a read through, and that includes the calls of a sub-task a replay delegated to, which runs in shadow mode with no recording of its own), Tier 1 deterministic + Tier 2 answer scorers, cost comparisons, session signal scoring, and one-way `heldOut` / `locked` suite governance. Replays can shadow-apply several candidate targets at once (`bundleTargets`, recorded on the run report so a release gate can check the run covered a whole bundle); a `target` or bundle target that no bound provider can apply to a shadow replay (its port is not bound or has no per-trace shadow override) is refused with `EVAL_TARGET_UNSUPPORTED` before anything runs, so no report names a candidate the replay never used; every run report carries `statisticalSignificance` (95% Wilson lower bound on the pass rate and, when cases are paired against a baseline, a McNemar p-value over regressed/fixed cases), and `rotateHeldOutSuite` marks a new (empty or already held-out) suite `heldOut` and locks the previous held-out suite unless `lock: false`.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `evals` |
| **Package** | `@neusym/kit-evals@0.1.0` |
| **Section** | `assurance` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | `evals@1` |
| **Requires Ports** | `tasks@1` |
| **Optional Ports** | `redactor@1`, `diagnostics@1`, `model@1`, `budget@1`, `artifacts@1`, `scheduler@1`, `skills@1`, `rules@1`, `model-router@1`, `constraints@1` |

## Extension Points

- **Runs:** `context.build`

| Point | Kind | Stage | Phase | Optional |
|---|---|---|---|---|
| `action.execute` | `intercept` | `record-calls` | `observe` | Yes |
| `action.execute` | `intercept` | `replay-recorded` | `replay` | Yes |

## Events

- **Publishes:** `eval.completed`
- **Listens:** `feedback.recorded`, `task.changed`, `signal.resolved`
- **Delivery Policy:** `onFailure: "dead-letter"`

## Owned State & Collections

- **Owns:** `eval_suite`, `eval_case`, `eval_trial_case`, `eval_run`, `eval_binding`, `eval_recording`

| Collection | Indexes |
|---|---|
| `eval_suites` | `by_kind` (`kind`) |
| `eval_cases` | `by_suite` (`suite`) |
| `eval_trial_cases` | `by_suite` (`suite`) |
| `eval_runs` | `by_suite` (`suite`) |
| `eval_bindings` | `by_eval_run` (`evalRunId`) |
| `eval_recordings` | `by_kind` (`kind`) |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `autoCaptureSuite` | `string` | `""` | No | — |
| `maxRepeats` | `integer` | `10` | No | *(min: 1)* |
| `liveReadsOnMiss` | `boolean` | `false` | No | — |
| `recordLiveCalls` | `boolean` | `true` | No | Record what each live tool execution returned (redacted), so the run can be captured as a case. Only for runs whose capture is content. |
| `recordingRetentionDays` | `integer` | `30` | No | Default age in days past which pruneRecordings deletes a live run's tool recording (captured cases keep their own copy). *(min: 0)* |
| `judgeCooldownMs` | `integer` | `0` | No | Minimum interval per case between repeated model-judge evaluations. *(min: 0)* |
| `maxJudgeCallsPerRun` | `integer` | `100` | No | Maximum number of model-judge calls permitted in a single eval suite run. *(min: 0)* |
| `judgeEstimatedCostPerCallUsd` | `number` | `0.002` | No | Estimated USD cost per model-judge invocation for previewSuiteCost. *(min: 0)* |
| `costRegressionRatio` | `number` | `1.2` | No | Default candidate/baseline cost or token ratio above which cost increases are flagged. *(min: 1)* |
| `autoCaptureScorerFeedback` | `boolean` | `false` | No | When false (default), implicit scorer feedback does not feed autoCaptureSuite unless a person or enabled policy backs it. |
| `trialRole` | `string` | `"eval"` | No | Worker role assigned to live sandbox trial tasks started by startTrialRun (routed to a draft-level evaluation workspace). *(pattern: `^[a-z0-9][a-z0-9._-]{0,63}$`)* |
| `verifyRole` | `string` | `"verifier"` | No | Default worker role assigned to post-run verification tasks declared by a trial case's check.verify. *(pattern: `^[a-z0-9][a-z0-9._-]{0,63}$`)* |
| `trialDeadlineMs` | `integer` | `3600000` | No | Default deadline in milliseconds for asynchronous trial runs started by startTrialRun. *(min: 1000)* |

## Workspace Wiring

```yaml
level: review
kits:
  - "@neusym/kit-evals@0.1.0"
```
