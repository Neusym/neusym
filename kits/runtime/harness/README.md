# @nsym/kit-harness

Native multi-step LLM agent executor (`executor@1`) supporting versioned `agent_defs`, in-flight manifest pinning, multimodal content & streaming, `parallelSafe` read batching, token-budget context compaction, optional max-steps synthesis, and wait/resume parking.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `harness` |
| **Package** | `@nsym/kit-harness@0.1.0` |
| **Section** | `runtime` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | `executor@1` |
| **Requires Ports** | `model@1`, `tools@1`, `tasks@1` |
| **Optional Ports** | `budget@1`, `secrets@1`, `model-router@1`, `blobs@1` |

## Extension Points

- **Runs:** `context.build`, `harness.step`

## Events

- **Publishes:** `model.called`
- **Listens:** —

## Owned State & Collections

- **Owns:** `agent_def`, `run_manifest`

| Collection | Indexes |
|---|---|
| `agent_defs` | `by_name` (`name`), `by_kind` (`kind`) |
| `run_manifests` | `by_run` (`runId`) |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `maxSteps` | `integer` | `20` | No | *(min: 1)* |
| `loopRepeatThreshold` | `integer` | `3` | No | *(min: 1)* |
| `maxTokenRequeues` | `integer` | `10` | No | Times in a row a run's step may be requeued on a transient refusal (other runs hold the tokens or cost its model call needs, TOKENS_RESERVED, or a guard commit kept losing races with them, GUARD_COMMIT_CONFLICT) before the task is halted (REQUEUE_LIMIT_EXCEEDED). *(min: 0)* |
| `maxSeenToolChars` | `integer` | `4000` | No | Compacts previously-seen tool messages longer than this many characters in outbound model prompts (0 disables trimming; full results remain in checkpoints). *(min: 0)* |
| `synthesizeOnMaxSteps` | `boolean` | `false` | No | When true, reaching maxSteps runs one final tools-off synthesis call (still subject to step guards and completion gates) instead of immediately halting. |
| `billingMode` | `"local"` \| `"external-proxy"` | `"local"` | No | Controls whether this harness charges model calls to the local budget kit ('local') or delegates per-call reservations and settlement to an external proxy ('external-proxy'). |
| `maxParallelToolCalls` | `integer` | `1` | No | Maximum number of contiguous parallelSafe read tool calls executed concurrently in a single live turn (1 disables parallel batching; capped at 4). *(min: 1, max: 4)* |
| `maxAttachmentBytes` | `integer` | `10485760` | No | Maximum byte size of a single hydrated multimodal blob attachment sent to model@1. *(min: 1024)* |
| `maxContextTokens` | `integer` | `0` | No | Soft token budget for outbound model prompts; when exceeded, older seen turns are folded into a compact summary while checkpoints retain full history (0 derives 75% of model contextWindow when known). *(min: 0)* |
| `keepRecentTurns` | `integer` | `2` | No | Number of most recent assistant+tool turns kept intact during token-budget context compaction. *(min: 1)* |

## Workspace Wiring

```yaml
level: review
kits:
  - "@nsym/kit-harness@0.1.0"
```
