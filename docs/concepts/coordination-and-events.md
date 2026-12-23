# Coordination and Events

This page explains how work starts, runs and stays coordinated when one prompt and one answer are not enough. Each part below is a kit: plug in only what your job needs ([Build an Environment](../guides/build-an-environment.md)). The [Kit Catalog](../../kits/README.md) links each kit's full settings.

```mermaid
flowchart LR
  OUT["webhook or API"] --> IN[intake]
  LOG[(event log)] -- "trigger rule" --> IN
  LOG -- "route (EE)" --> ER[event-router]
  TM[scheduler timers] --> PL["goals + planner"]
  IN --> T[tasks]
  ER --> T
  PL --> T
  T --> Q["queue tasks:role"]
  Q --> WP[worker-pool]
  WP --> X[executor]
  X -- "state and events, one commit" --> LOG
```

## Events

A kit saves each change together with the events that describe it, in one store transaction: both are saved or neither is. The event log is append-only, and each event gets a sequence number (`seq`).

The bus (port `bus@1`) delivers the log to every kit that listens: `bus-inproc` inside one process, `bus-postgres` (Enterprise) across processes. Each kit has its own cursor and gets each event it listens to at least once, in `seq` order. A kit chooses in `kit.json` (`events.delivery`) where it starts and what a failed handler does:

| Setting | Values | Default |
|---|---|---|
| `startAt` | `beginning` replays the whole log the first time; `latest` starts at the end (kits that start work, like `intake`). | `beginning` |
| `onFailure` | `block` retries the event and holds everything after it (kits that keep a view of history, like `diagnostics`). `dead-letter` retries up to `maxAttempts` (default 5), then sets it aside (kits that react). | `block` |

`neusym events <dir> --failures` lists failed deliveries, and `--redeliver` tries the set-aside events again.

A handler only records what changed. A kit whose reaction calls a model or another slow service hands that part to a job (port `jobs@1`, provided by `worker-pool`), as `memory-consolidation` and `search-vector` do. The workers that run queued tasks run these jobs after delivery, as the actor whose change started them: `neusym run`, `neusym work`, the server's worker loop, and the event flush at the end of a CLI command. A failing call fails the job, which is retried later; it never holds the event.

The kernel stamps each event with its actor, its cause, and its depth: the number of event hops from the work that started the chain. Kits cannot set these. A commit deeper than the kernel's `maxEventDepth` (default 8) fails with `EVENT_DEPTH_EXCEEDED`, so events that keep causing each other stop. Work that advances in bounded steps over many events, such as a plan, keeps its place instead: a kit anchors it once (`handles.eventChains`) and continues each step from one hop below the anchor, for at most the anchor's budget. A plan dispatches its steps that way, so a plan of fifty steps stays a few hops deep; if a plan's work still meets the limit, the plan pauses with `PLAN_EVENT_DEPTH_EXCEEDED`, and resuming it continues from a fresh chain. A task that waits wakes one hop below where it first waited, however often it waits, and a timer that follows another (`continues`) keeps that timer's place, which is how a plan that repeats a check keeps running.

## How work starts

A person or program starts work directly: `neusym run`, the server's `POST /tasks`, or your own code. Everything else goes through a kit.

Outside events come in through `intake`. By default it accepts only registered producers. It admits each `(source, eventId)` once, refuses an event older than one it already took for the same `intentKey`, and marks the payload untrusted (tainted). The server's signed `POST /webhooks/:source` route goes through it ([Deployment](../operations/deployment-and-api.md)).

Intake's trigger rules (`triggers`) turn events into tasks. A prompt may name only the fields the kernel stamped, like `{{taskId}}`; the payload reaches the task as tainted context. With `intake` and `worker-pool` loaded (and `contextIssuer: [worker-pool]` granted), this rule asks a reviewer to check every finished task:

```yaml
kitConfigs:
  tasks:
    allowedCreateRoles: [reviewer]
  worker-pool:
    allowedRoles: [reviewer]           # this pool serves the reviewer queue
  intake:
    triggers:
      - id: review-answers
        on: task.changed
        where:
          payload.status: completed
          payload.workerRole: { $exists: false }   # skip the reviewer's own tasks
        prompt: "Check the answer of task {{taskId}}."
        workerRole: reviewer
```

After `neusym run ./my-env "How many invoices are overdue?"`:

```text
$ neusym tasks ./my-env
task_…01a  [queued]  role=reviewer  Check the answer of task task_…008.
task_…008  [completed]  How many invoices are overdue?
$ neusym events ./my-env
seq  time                      type             source   depth  actor  caused by  run     task
5    2026-11-30T13:29:59.190Z  task.changed     tasks    0      cli    -          run_…i  task_…008
6    2026-11-30T13:29:59.197Z  intake.accepted  intake   1      cli    evt_…014   run_…i  task_…008
7    2026-11-30T13:29:59.200Z  task.changed     tasks    1      cli    evt_…014   run_…i  task_…008
```

Event 5 is the first task finishing; events 6 and 7, one hop deeper, admit the reviewer task. `neusym work ./my-env` runs it. A rule that fires on its own tasks (`payload.status: queued` and nothing else) stops at the depth limit:

```text
✗ kit:intake on task.changed #21 · set aside after 5 attempt(s) · Event "intake.accepted" from "intake" would be 9 hops from the work that started its chain; the limit is 8. Events that keep causing each other are refused here.
```

When an event needs a judgment call, a router (`event-router`, Enterprise) picks where it goes. A `rule` route matches the event and creates its task at once. A `semantic_llm` route, or a `hybrid` one whose rule does not match, queues a check task instead: a model must pick one route id from a closed list and sees the payload only as tainted context. Below `minConfidence`, the event goes to a person by default. Each decision is published as `route.decided`, `route.ignored` or `route.escalated`.

A goal (`goals`) records what the work is for, `finite` or `continuous`. The planner (`planner`) turns a goal into steps with dependencies, run up to `maxParallelSteps` at a time (default 1), with outputs passed between steps (`$fromStep`), fan-out (`forEach`), retries and up to two replans. A continuous goal gets a check task every `checkIntervalMs` (default one minute). Revising a goal stops plans made for the old version. CLI: `neusym goals create <dir> --title <text> --kind continuous`, then `neusym plans create <dir> --goal <goalId>`.

A plan can carry a `priority` (0 to 100) and an `urgency` that every task it creates inherits, so a worker pool takes a more urgent plan's waiting work first; a model's `planner.create_plan` call cannot set them unless `allowModelPriority` is on. A step that a later step's retry reruns can start from its own previous attempt: a `$fromStep` that names the step itself with `attempt: "previous"`, and an `orElse` for the first attempt (for example the archive it would otherwise start from). Goals can carry labels, set once when they are created (`neusym goals create ... --label kind=feature`), and be listed by them.

A queue with capacity (`admission`) holds work until there is room. Work is submitted once per group under a key (`submit`, or the `admission.submit` tool from a procedure step), by a named source, with what to start: a goal and its plan, or one task. It waits while the queue (`maxActive`) or its group is full, while its source has used its starts for the day (`startsPerDay`), or until an operator releases it (`hold`); a parent chain deeper than the source's `maxDepth` is refused. Waiting work starts by priority, then age, for the actor that submitted it, and the end of the work it started (its plan done, failed or cancelled, its task finished) starts the next with no command in between. Hosts that share a store never start more than `maxActive` between them. A submission's title and description reach the work only as untrusted context. `neusym admission list|release|cancel` and `GET /admission` show and steer the queue; the kit needs the `contextIssuer` grant.

Timers (`scheduler`) are durable, one-shot or repeating: plan checks, approval expiry, and, with `waitTool` on, an agent pausing its own run (`scheduler.wait`). Like `worker-pool`, `scheduler` acts for every tenant, so it needs the `contextIssuer` grant.

## How work runs

A task runs on the environment's one executor (port `executor@1`; [swapping it](../guides/build-an-environment.md#4-swap-a-part)):

| Executor | What it runs |
|---|---|
| `harness` | A model loop: model, tools, model. Agent definitions are versioned, and each run is pinned to the setup it started with. |
| `cli-executor` | An external agent CLI (through a `cli-harness@1` driver) inside a `runner@1` session, such as a Docker container. Changed files come back as a tree-delta archive, saved as untrusted evidence. For a task with an `outputSchema`, an agent whose final reply does not fit is asked again in the same session (`replyFollowUps`, default 2) before the task fails. |
| `procedure-executor` | No model: one registered tool per task, chosen by worker role, with the task's `procedureInput` as arguments. |

A task names its agent by an exact version (`agentDefId`) or by name (`agentDefName`): a run of a task that names one uses that name's active version, or a canary's candidate, when it starts, so a promotion reaches the next task ([which version a task runs](./knowledge-and-learning.md#which-version-a-task-runs)).

A task may name a `workerRole` (one that `tasks` lists in `allowedCreateRoles`) and then waits in the queue `tasks:<role>`. `worker-pool` serves the roles in its `allowedRoles`; `neusym work` runs due timers, queued tasks and the jobs kits deferred until none are left, and sweeps what a crash left open (`UNKNOWN` operations it can probe, stalled saga compensations), as the server's worker loop does. A run that throws is retried from its checkpoint up to `maxAttempts` (default 3), then fails with `RETRIES_EXHAUSTED`. If a worker loses its job lease, another takes the job over and the old run stops with `LEASE_LOST` (`resilience` also checks this before every step). Environment folders that share one store can serve different roles, each with its own level and kits.

A run that its model provider refuses for a usage or rate limit is not retried that way. It waits in the queue until the provider's reset time (the task's `notBefore`), keeping its run, and while the limit holds, other runs on the same model driver (`harness`) or CLI adapter (`cli-executor`) wait without calling it. `model.limit_reached` announces each limit once, for `alerts` to forward. A CLI adapter's limit is recognised from signals the operator sets on the ACP driver (`limitSignals`). An agent that reports its limit as a short ordinary reply can be matched too (`replyNotices`), but since a model can write any reply, such a limit holds back only its own task, never the adapter's other runs.

A run can also ask a person to choose (`choices`): a question with two to eight options, one marked recommended, optionally a default taken after a wait. The asking task waits; a person answers with `neusym choices answer <dir> <id> --option <id> --as <actorId>` or `POST /choices/:id/answer`, and the run gets back only the chosen option's id, which a later plan step can branch on (`when`). Only a call no model chose may set the default and the wait, so an agent cannot answer its own question.

## Several agents on one job

Leases (`blackboard`) keep parallel workers out of each other's files. Before changing files, a worker leases paths: `exclusive`, `shared-read` or `symbol-write`. A clash is refused (`RESOURCE_LOCK_CONFLICT`); when waiting would close a cycle, the youngest run gets `DEADLOCK_YIELD` and gives way. Leases expire and end with their task. Runs can also freeze an interface contract (writes to it fail with `CONTRACT_FROZEN`) and leave notes for the other runs' context. `cli-executor` takes the lease in a task's `procedureInput.lease` first, and a changed file outside it fails the run (`CLI_LEASE_SCOPE_VIOLATION`).

A CLI agent works with its own tools, but it can also call platform tools while it runs (`runTools` in `cli-executor`): read and draft tools such as `blackboard.note_put`, `blackboard.contract_list` or `working_state.read`, served to it for that run only (the ACP driver serves them as an MCP server). Every call acts as the run, as tainted, and goes through the tool gateway's guards; a call that would wait for a signal is refused (`RUN_TOOL_WAIT_UNSUPPORTED`), since a CLI session cannot be parked. With `liveUpdateIntervalMs` set, context that appears while the agent runs, such as a peer's new frozen contract or note on its leased paths, is sent into the running turn under a `[live update]` header, through the same context filters, and recorded on the run.

Who froze a contract decides whether agents see it as trusted. A contract published by a procedure step (`contractToolAuthor: system` in `blackboard`, for a call no model chose, from clean context) is a system contract: no agent can revise or invalidate it, and it reaches agents as trusted. A contract an agent published, or one published from tainted context, is untrusted reference data, as every note is. Leases, contracts and notes live in the store, so environment folders that share one store share one board: a contract a model-free workspace freezes reaches the agents of another workspace.

With `delegation`, a task hands work to other agents, alone or in batches, and waits for `all` or `any`. Children share the parent's budget scope and taint, nesting stops at `maxDepth` (default 2), and children still running are halted when the parent fails.

Parallel `cli-executor` runs each return an archive of their changes. A later task can start from several (`applyArchiveArtifactIds`), or `sandbox.integrate_archives` can merge them, check that exported symbols still agree, and run one allowlisted command on the result. When two archives change one file, `archiveConflictStrategy` decides: `fail` (the default) refuses, `text-merge-3way` merges lines, and `ast-merge-3way` (the default of `integrate_archives`) merges part by part. Despite its name, `ast-merge-3way` builds no syntax tree: it is a structured entity merge. Plain code in `libs/workspace-merge` (`mergeStructured3Way`) splits each file into top-level parts: JSON keys, JavaScript and TypeScript imports, export lists and named declarations (decorators and overloads included), top-level units of Python, Go, Rust, YAML and SQL. Comments and blank lines travel with the part they precede, and text neither side touched comes out as it was. Import and export lists merge as sets of names. When both archives change unnamed top-level statements, or one reorders them, the file gets the line merge, so two edits of one statement can never both run. Other files get the line merge too. Two archives that change the same part fail with `SESSION_ARCHIVE_CONFLICT`. Both merges take the same change in several archives as one: parallel runs that each start from a shared earlier archive export its new files, deletions and edits again, and those merge cleanly (`fail` still refuses any file two archives share). A deployment that wants a real syntax-tree merge for a language can pass its own driver (`StructuredLanguageDriver`) to `mergeStructured3Way`.

## Long-running work

Three kits keep a long task on track. `examples/coding-benchmark` runs one task with and without them ([README](../../examples/coding-benchmark/README.md)).

| Kit | Problem | What it does |
|---|---|---|
| `working-state` | The agent loses track after many steps | Keeps a ledger per goal or task (`known`, `tried`, `next`, `never`) plus an operator-set goal summary, and adds it to each new run's context (again after old turns are compacted). What the model writes stays marked untrusted. |
| `convergence` | The agent repeats an approach that failed | Fingerprints each attempt and feeds back `EXPECTED / SAW / FENCE / DEAD ENDS`. When one fingerprint repeats `maxSameSawRepeats` times (default 2), the next step is refused with `HALT_SAME_SAW_REPEATED`. |
| `constraints` (in `kits/reasoning`) | Key rules get lost in long prompts | Keeps versioned one-line rules (`never`, `always`, `required_check`, `split_rule`), matched by worker role or leased path, and adds them to the context. A `required_check` becomes a check `completion-gate` runs before the task closes. |

## Across systems (Enterprise)

A saga (`saga`, level `execute`) undoes a change that spans several systems. Each step is registered with the tool that undoes it. When the task fails, or an operator runs `neusym sagas compensate`, the undo calls run in reverse order through `tool-gateway` and `operation-journal`. A step whose call may still land waits in `needs_reconciliation`.

`a2a-bridge` connects other agent runtimes over the Agent-to-Agent (A2A v1.0) protocol. Inbound tasks are admitted once per external id and marked tainted. Outbound, the `a2a.delegate` tool reaches only peers listed in `peers`, can pin a peer's Agent Card hash (`cardSha256`), caps spend per peer (`maxCostUsd`), and returns untrusted output.

What tainted and untrusted content may not do is in [Authority and Safety](./authority-and-safety.md). How kits declare ports and events is in [Architecture](./architecture.md).
