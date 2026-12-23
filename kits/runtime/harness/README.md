# @neusym/kit-harness

Native multi-step LLM agent executor (`executor@1`) supporting versioned `agent_defs` (a live, non-eval task without its own `agentDefId` follows the canary/active routing of an optional `releases@1`), in-flight manifest pinning, multimodal content & streaming, `parallelSafe` read batching, token-budget context compaction, optional max-steps synthesis, and wait/resume parking.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `harness` |
| **Package** | `@neusym/kit-harness@0.1.0` |
| **Section** | `runtime` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | `executor@1` |
| **Requires Ports** | `model@1`, `tools@1`, `tasks@1` |
| **Optional Ports** | `budget@1`, `redactor@1`, `model-router@1`, `blobs@1`, `releases@1` |

## Extension Points

- **Runs:** `context.build`, `harness.step`

## Events

- **Publishes:** `model.called`, `model.limit_reached`
- **Listens:** —

## Owned State & Collections

- **Owns:** `agent_def`, `run_manifest`

| Collection | Indexes |
|---|---|
| `agent_defs` | `by_name` (`name`), `by_kind` (`kind`) |
| `provider_limits` | — |
| `run_manifests` | `by_run` (`runId`) |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `maxSteps` | `integer` | `20` | No | *(min: 1)* |
| `loopRepeatThreshold` | `integer` | `3` | No | *(min: 1)* |
| `maxTokenRequeues` | `integer` | `10` | No | Times in a row a run's step may be requeued on a transient refusal (other runs hold the tokens or cost its model call needs, TOKENS_RESERVED, or a guard commit kept losing races with them, GUARD_COMMIT_CONFLICT) before the task is halted (REQUEUE_LIMIT_EXCEEDED). *(min: 0)* |
| `maxLimitRequeues` | `integer` | `10` | No | Times a run may wait in the queue for a model provider's limit before it halts with REQUEUE_LIMIT_EXCEEDED; see Provider limits below. *(min: 0)* |
| `limitWaitMs` | `integer` | `60000` | No | How long runs on a model driver wait after it met a limit that came without a reset time (no Retry-After). *(min: 1000)* |
| `maxLimitWaitMs` | `integer` | `86400000` | No | The longest wait for a limit, whatever reset time the provider gave. *(min: 1000)* |
| `maxSeenToolChars` | `integer` | `4000` | No | Compacts previously-seen tool messages longer than this many characters in outbound model prompts (0 disables trimming; full results remain in checkpoints). *(min: 0)* |
| `synthesizeOnMaxSteps` | `boolean` | `false` | No | When true, reaching maxSteps runs one final tools-off synthesis call (still subject to step guards and completion gates) instead of immediately halting. |
| `billingMode` | `"local"` \| `"external-proxy"` | `"local"` | No | Controls whether this harness charges model calls to the local budget kit ('local') or delegates per-call reservations and settlement to an external proxy ('external-proxy'). |
| `maxParallelToolCalls` | `integer` | `1` | No | Maximum number of contiguous parallelSafe read tool calls executed concurrently in a single live turn (1 disables parallel batching; capped at 4). *(min: 1, max: 4)* |
| `maxAttachmentBytes` | `integer` | `10485760` | No | Maximum byte size of a single hydrated multimodal blob attachment sent to model@1. *(min: 1024)* |
| `maxContextTokens` | `integer` | `0` | No | Soft token budget for outbound model prompts; when exceeded, older seen turns are folded into a compact summary while checkpoints retain full history (0 derives 75% of model contextWindow when known). *(min: 0)* |
| `keepRecentTurns` | `integer` | `2` | No | Number of most recent assistant+tool turns kept intact during token-budget context compaction. *(min: 1)* |
| `watchdogIntervalMs` | `integer` | `5000` | No | How often (ms) an in-flight model call polls the kill switch, shared budget scope, and run claim epoch to abort mid-flight via AbortSignal (0 disables polling). *(min: 0)* |
| `maxCompletionRetries` | `integer` | `2` | No | How many times a refused task.complete (e.g. TASK_CRITERIA_UNMET, GOAL_CRITERIA_UNMET, MISSING_COMPUTED_EVIDENCE) is told to the model, with the reason, for another attempt while steps remain. The run ends sooner when the model answers without calling a tool and is refused for the same reason again. 0 ends the run as failed on the first refusal. *(min: 0)* |

## Provider Limits

A model call the provider refuses for a usage or rate limit (`MODEL_RATE_LIMITED`, an HTTP 429, after any `model-router@1` failover) does not fail the run, and the worker pool does not spend its attempts retrying it. The run's usage so far is checkpointed and the task goes back to `queued` with `haltCode` `MODEL_RATE_LIMITED` and `notBefore` set to the provider's reset time (its `Retry-After`, the driver's `retryAfterMs`; `limitWaitMs` from now when there is none, never more than `maxLimitWaitMs`). It keeps its run and resumes at the same step. The limit is recorded for the run's model driver (collection `provider_limits`, shared with `cli-executor` through `@neusym/lib-kit-helpers`): until it passes, every other run on that driver goes back to the queue the same way before it calls the model. The first run to meet a limit publishes `model.limit_reached` (`adapter` `model:<driver id>`), once per limit. Each such requeue counts toward `maxLimitRequeues`; past it the run halts with `REQUEUE_LIMIT_EXCEEDED`.

## Tools Offered to the Model

The model is offered the tools `tools@1` lists, narrowed to the agent definition's `toolAllowlist` when it has one. A tool whose declared effect is above the workspace level (a `draft` tool in a `review` environment) is not offered: the kernel refuses every call to it (`LEVEL_CEILING_DENIED`), so offering it would only invite calls that fail. A call made to it by name still reaches the gateway and is refused there.

## Run Manifest

Every run is pinned to a `run_manifests` record whose `manifestId` hashes everything the harness controls that changes how a run behaves, so runs with the same id ran the same setup and their outcomes can be grouped: the deployment (level, kit and driver versions), harness version, model driver, tool set (descriptions and schemas), output schema, agent definition, route policy, the loop limits in `config` (`maxSteps`, `loopRepeatThreshold`) and, in `settings`, `synthesizeOnMaxSteps`, `maxCompletionRetries`, `maxContextTokens`, `keepRecentTurns`, `maxSeenToolChars`, `maxParallelToolCalls` and `maxAttachmentBytes`. `billingMode`, `watchdogIntervalMs` and `maxTokenRequeues` are left out: they change who is billed, how often a call is polled and how long a step waits out contention, not what the model is sent or how the loop ends. A run resumed under a different setup keeps its first id and lists the new one in `resumedUnder`.

## Workspace Wiring

```yaml
level: review
kits:
  - "@neusym/kit-harness@0.1.0"
```
