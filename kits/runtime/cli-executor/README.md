# @neusym/kit-cli-executor

Executor kit providing `executor@1` for running external command-line agents inside persistent `runner@1` sessions via a bound `cli-harness@1` driver with watchdog enforcement and tree-delta evidence capture.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `cli-executor` |
| **Package** | `@neusym/kit-cli-executor@0.1.0` |
| **Section** | `runtime` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `draft` |
| **Provides Ports** | `executor@1` |
| **Requires Ports** | `cli-harness@1`, `runner@1`, `tasks@1`, `artifacts@1` |
| **Optional Ports** | `blackboard@1`, `budget@1`, `releases@1`, `redactor@1`, `tools@1` |
| **Required Capabilities** | `runner@1`: `sessions` |

## Extension Points

- **Runs:** `context.build`, `context.delta`, `harness.step`

## Events

- **Publishes:** `agent.tool_called`, `model.called`, `model.limit_reached`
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
| `adapter` | `string` | `"default"` | No | Adapter name passed to the bound cli-harness@1 driver. *(minLength: 1)* |
| `image` | `string` | — | No | Container image pinned for sessions opened by this executor (defaults to runner default when omitted). *(minLength: 1)* |
| `timeoutMs` | `integer` | `900000` | No | Maximum duration in milliseconds for one CLI agent run. *(min: 1)* |
| `watchdogIntervalMs` | `integer` | `5000` | No | How often in milliseconds a running CLI agent is checked against kill switch, budget limits, and run claim epoch. *(min: 10)* |
| `sessionTtlMs` | `integer` | `3600000` | No | Session time-to-live in milliseconds passed to runner.openSession. *(min: 1000)* |
| `defaultSession` | `object` | — | No | Fallback session source when a task does not specify procedureInput.session. |
| `sessionMounts` | `object[]` | `[]` | No | Read-only host folders mounted into every session; see Session mounts below. |
| `billingMode` | `"local"` \| `"external-proxy"` | `"local"` | No | Controls whether usage observations charge the local budget kit ('local', where the step guard also reserves what the budget scope has left for the run until its usage settles) or delegate billing, and per-call reservations, to an external proxy ('external-proxy'). |
| `relaySocketPath` | `string` | — | No | Optional host Unix relay socket path forwarded to runner.openSession. *(minLength: 1)* |
| `maxRawStreamBytes` | `integer` | `1048576` | No | Maximum raw stream log bytes saved as a data artifact (0 disables saving raw stream). *(min: 0)* |
| `maxTokenRequeues` | `integer` | `10` | No | Consecutive transient step refusals (TOKENS_RESERVED, GUARD_COMMIT_CONFLICT) allowed before halting with REQUEUE_LIMIT_EXCEEDED. *(min: 0)* |
| `maxLimitRequeues` | `integer` | `10` | No | Times a run may wait in the queue for a model provider's limit before it halts with REQUEUE_LIMIT_EXCEEDED; see Provider limits below. *(min: 0)* |
| `limitWaitMs` | `integer` | `900000` | No | How long runs for an adapter wait after it met a limit that came without a reset time. *(min: 1000)* |
| `maxLimitWaitMs` | `integer` | `86400000` | No | The longest wait for a limit, whatever reset time the provider gave. *(min: 1000)* |
| `replyFollowUps` | `integer` | `2` | No | For a task with an `outputSchema`: how many times the agent is asked again, in the same session, when its final reply holds no JSON value that fits (0: never); see Structured Output below. *(min: 0, max: 5)* |
| `requireBlackboardLease` | `boolean` | `false` | No | When true, fail closed at boot if blackboard@1 is unbound and refuse tasks lacking procedureInput.lease. |
| `enforceLeasePaths` | `boolean` | `true` | No | Verify every mutated entry in the exported RunnerSessionArchive is covered by the held lease paths. |
| `leaseConflictBehavior` | `"requeue"` \| `"fail"` | `"requeue"` | No | Action when blackboard.acquireLease returns RESOURCE_LOCK_CONFLICT. |
| `maxLeaseRequeues` | `integer` | `10` | No | Consecutive RESOURCE_LOCK_CONFLICT requeues allowed before halting with REQUEUE_LIMIT_EXCEEDED. *(min: 0)* |
| `liveUpdateIntervalMs` | `integer` | `0` | No | How often new context is sent into the running turn (0: never); see Live updates below. *(min: 0)* |
| `runTools` | `string[]` | `[]` | No | `tools@1` tools offered to the CLI agent while it runs; see Run tools below. |
| `leaseTtlMs` | `integer` | `300000` | No | Default blackboard path lease TTL in milliseconds when procedureInput.lease.ttlMs is omitted; must be at least twice watchdogIntervalMs (the watchdog renews below half the TTL). *(min: 1000)* |

### Session mounts (`sessionMounts`)

Sessions have no network, so an agent cannot install what its tests depend on. `sessionMounts` lists host folders, `{ hostPath, target, strategy? }` as the sandbox kit's `verifyMounts`, that every session this executor opens holds read-only at `target`. The runner checks each `hostPath` against its `allowedMountRoots` (a refusal fails the task with `SESSION_SOURCE_INVALID`). Nothing under a mount target enters the exported archive, counts as a change for the lease check, or changes the session's base digest, so the archive applies over the same base with or without the mount. Only kit config mounts folders: a task whose `procedureInput.session` names `mounts` fails with `CLI_SESSION_MOUNTS_NOT_ALLOWED`. The mounts set the run manifest's id.

A container runner bind-mounts the folder read-only, at no cost when the session opens. A runner whose command runs on the host (`runner-process`, `runner-firecracker`) puts a private copy in the work tree, so the agent cannot write through to the host folder; the copy follows the runner's `snapshotStrategy` (a copy-on-write clone per file with `cow` or `auto`) and costs one file creation per file: about 6–7 s for 20,000 files on an APFS laptop. Keep a large dependency folder on a container runner, or out of the session (Node, for one, also finds packages in a parent folder of the work tree).

### Provider limits

Many sessions can share one model provider account, and a usage or rate limit would otherwise fail them all at once and use up their plan steps' attempts. When the `cli-harness@1` driver reports that the provider refused the run for a limit (`errorCode` `CLI_PROVIDER_LIMIT`, with `providerLimit.resetsAtMs` when the provider said when it resets; the ACP driver recognises it from signals the operator configures per adapter), the run is not failed: its unfinished files are dropped (no archive is saved), the usage it reported so far stays charged, and the task goes back to `queued` with `haltCode` `CLI_PROVIDER_LIMIT` and `notBefore` set to the reset time (or `limitWaitMs` from now when there is none, never more than `maxLimitWaitMs`). It keeps its run, so the plan step's attempt does not rise, and the worker pool leases it no earlier, past its usual backoff ceiling.

The limit is recorded per adapter (collection `provider_limits`): until it passes, every other run for that adapter goes back to the queue the same way before it opens a session, takes a path lease or reserves budget, so a limit costs one failed turn, not one per queued task. The first run to meet a limit publishes `model.limit_reached` (`adapter`, `resetsAt`, `waitUntil`, `code`, the task and run), once per limit, for `alerts` to forward by rule. Each such requeue counts toward `maxLimitRequeues`; past it the run halts with `REQUEUE_LIMIT_EXCEEDED`.

Some agents report a limit as an ordinary short reply that ends their turn, which the ACP driver can match (`limitSignals.replyNotices`); the driver then says so (`providerLimit.fromReplyText`). A model can be talked into writing such a reply, so a limit read from reply text holds back only its own task: it is not recorded in `provider_limits`, other runs for the adapter go on and open their own sessions, and its wait is bounded as any limit's (`limitWaitMs` without a reset time, at most `maxLimitWaitMs`; a reset said as a wait, `providerLimit.resetsInMs`, is added to the executor's own clock). It counts toward `maxLimitRequeues` like any limit, and each such wait publishes its own `model.limit_reached` with `fromReplyText: true`.

### Path leases (`procedureInput.lease`)

A task may carry `procedureInput.lease: { resourceScope, paths, mode?, ttlMs? }` (`mode` is `exclusive`, the default, or `symbol-write`). The lease is acquired before the prompt is built and the session opens, so `blackboard@1`'s `blackboard-live-sync` collector can add the frozen contracts and other runs' notes on the leased scope to the prompt (the agent gets no other context during the run). It is renewed by the watchdog once less than half its TTL is left, checked again before the run's outcome is recorded (a lapsed or lost lease halts the run with `RESOURCE_LOCK_CONFLICT`), and released in `finally` only while this worker still holds the run's claim epoch. A coded blackboard refusal (for example a TTL above its maximum) fails the task with `CLI_LEASE_INVALID`.

### Run tools (`runTools`)

A CLI agent works with its own tools (files, shell); it gets the platform's context once, in its prompt. `runTools` lists `tools@1` tools it may also call while it runs, such as `blackboard.note_put`, `blackboard.note_list`, `blackboard.contract_list` or `working_state.read`. A run offers those that are registered with a `read` or `draft` effect and are in the pinned agent definition's `toolAllowlist` when it has one; an `execute` or `commit` tool is never offered. The `cli-harness@1` driver hands them to the agent for that run only (the ACP driver as an MCP server; see its README).

Every call acts as the run: `cli-executor` invokes `tools@1` with the run's own context (tenant, actor, task and run ids), never with anything the agent sends, and as tainted, since a CLI run reads files from its start. The gateway's guards decide each call as for a harness agent: with `injection-guard` (required at `review` and above), a `draft` tool runs only when its `taintedDraftAllowlist` names it. A call that would wait on a signal (an approval, another task) is refused with `RUN_TOOL_WAIT_UNSUPPORTED`, since a CLI session cannot be parked; the agent finishes its turn and says what it needs instead. Each call says `noWait`, so a tool that would park (`review.request`, `choice.request`) refuses before it starts anything, and no reviewers or questions are left waiting for a run that cannot wait for them. A name the run does not offer gets `RUN_TOOL_NOT_OFFERED`. With `runTools` set, the kit refuses to start without `tools@1` or with a `cli-harness@1` driver that lacks the `run-tools` capability.

### Live updates (`liveUpdateIntervalMs`)

With `liveUpdateIntervalMs` above 0, context that appears while the agent runs is sent into its running turn. Every interval the executor runs the `context.delta` collectors (as the harness does between steps; `blackboard@1` adds a peer's new frozen contract or note on the run's leased scopes), passes the items it has not sent through the `context.build` filters, and steers the kept ones into the turn under a `[live update]` header, rendered as the prompt renders context (untrusted items as reference data). What the prompt held is never sent, and an item sent or dropped by the filters is not looked at again. It stops when the turn ends. It needs a `cli-harness@1` driver with the `steering` capability (the kit refuses to start otherwise) and an agent that takes steering; Claude Code's ACP adapter does, and 0.113.0 stops its current generation to take the text, so keep the interval long.

The adapter does not echo steered text into the agent's stream, so the run records each update the agent took: the item ids and a sha256 of the exact text (plus the redacted text, up to 16 KiB, when the capture level keeps content) on its checkpoint (`executorState.liveUpdates`, at most 64) and in its trajectory (`cliLiveUpdates`), the items' harness artifact refs in `activeHarnessRefs`, and a `cli.live_update` span.

## Workspace Wiring

```yaml
level: draft
kits:
  - "@neusym/kit-cli-executor@0.1.0"
```

## Crash and Takeover Semantics (v1)

When a run is taken over by a new worker claim (higher `claimEpoch`), `cli-executor` reopens the runner session with `onTakeover: 'reset'` and checks `expectedBaseDigestSha256` against the digest pinned on the run's checkpoint. Any uncommitted in-progress files inside the previous session are discarded and the CLI agent starts again cleanly from the base tree.

Retaining partial in-session work across takeovers requires `onTakeover: 'adopt'` together with a CLI adapter capable of resuming its own conversation state; that is intentionally deferred beyond v1.

## Session Source, Image and Refusals

A task picks its session source with `procedureInput.session` (`workspace` or `baseDir`, plus `excludeDirs`, `replaceDefaultExcludes`, `excludePatterns`, `exportIgnoreDirs`); without one, the kit's `defaultSession` applies. The session can start from earlier runs' tree-delta archives with `applyArchiveArtifactId` or `applyArchiveArtifactIds` (merged per `archiveConflictStrategy`: `fail`, `text-merge-3way` or `ast-merge-3way`); a task that gives only these inherits `defaultSession`'s source. Each entry of `applyArchiveArtifactIds` is an id or a list of ids (what a plan gathers over a fan-out), flattened one level in order with an id named twice applied once, so a plan can join an archive it has one of with a gathered list; an empty list applies nothing (a fan-out with no items). A missing or malformed archive fails the task with `ARCHIVE_ARTIFACT_NOT_FOUND` or `INVALID_ARCHIVE_ARTIFACT`. The container image comes only from the kit's `image` config and is pinned in the run manifest. A task that sets `procedureInput.session.image` fails with `CLI_SESSION_IMAGE_NOT_ALLOWED` before any session opens.

Refusals that a retry would repeat end the task `failed` with the refusal's code instead of throwing, so a worker pool does not rerun the whole agent for each retry: `SESSION_ARCHIVE_CONFLICT`, `SESSION_ARCHIVE_TOO_LARGE`, `SESSION_UNREPRESENTABLE_ENTRY`, `SESSION_UNSAFE_SYMLINK`, `SESSION_BASE_CHANGED`, `SESSION_EXPIRED`, `RELAY_SOCKET_NOT_ALLOWED`, `SESSION_SOURCE_INVALID`, `RUNNER_IMAGE_NOT_ALLOWED`, `RUNNER_IMAGE_UNAVAILABLE`, `UNKNOWN_RUNNER_WORKSPACE`, `CLI_ADAPTER_NOT_FOUND` and `INSTRUCTIONS_SHA256_MISMATCH`. Other errors (the runner being unavailable, `RUNNER_UNAVAILABLE`, `SESSION_BUSY`, `SESSION_NOT_FOUND`, uncoded I/O errors) still throw and are retried. A lost claim throws `LEASE_LOST`.

## Structured Output (`outputSchema`)

A CLI agent has no structured response channel, so for a task with an `outputSchema` the executor appends an output-format note with the schema to the task prompt (before any context sections), asking the agent to end its final reply with one JSON value. After an `ok` run it reads that value back (the whole reply when it is JSON, else the last fenced code block that parses) and passes it to `tasks.completeTask` as `structuredOutput`, where `tasks@1` checks it against the schema. A reply with no JSON value fails the task with `OUTPUT_SCHEMA_INVALID` without asking `tasks@1`; a value that does not match the schema fails with the same code from `completeTask`.

An agent sometimes ends its turn with a reply that does not fit, most often an empty one. With `replyFollowUps` above 0 (default 2) and a `cli-harness@1` driver with the `reply-follow-ups` capability, the run passes the driver a final-reply check: after each turn that ends normally, the reply is judged as the finish will judge it (the same JSON value, checked against the schema by the validator `tasks@1` uses), and one that does not fit gets a follow-up prompt in the same session, up to `replyFollowUps` times; the last turn's reply is the run's output. The follow-up is the executor's own text: what is wrong (the reply was empty, held no JSON value, or its value does not match) and, for a mismatch, at most ten of the schema's messages, each cut to 300 characters and worded without the agent's value (no value, part of one, or property name the schema does not declare is quoted back). It holds no task text: the agent has the schema from its prompt. A turn that ended in an error, a provider limit, an abort, a timeout or another stop reason gets no follow-up. All turns are one run: their usage is charged as it comes, the run's `timeoutMs`, watchdog and lease cover them together, and the archive is exported after the last one, so the lease check sees the files of every turn. A reply that still does not fit fails the task with `OUTPUT_SCHEMA_INVALID` as above, and the halt reason says how often the agent was asked again. Each follow-up sent is recorded as live updates are: its number, the reason, the count of schema messages, a sha256 of the exact text (plus the redacted text, up to 8 KiB, when the capture level keeps content) on the checkpoint (`executorState.replyFollowUps`, at most 16) and in the trajectory (`cliReplyFollowUps`), and a `cli.reply_follow_up` span. With a driver without the capability, the first reply stands.

## Taint and Evidence

Because a CLI agent reads arbitrary files and produces output from them inside the session sandbox, every run is marked `tainted: true` from the start, its exported tree-delta archive is saved as an untrusted `evidence` artifact (`application/vnd.neusym.tree-delta+json`), and its completion observation is marked `untrusted: true`.
