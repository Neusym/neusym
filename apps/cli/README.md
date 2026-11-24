# @nsym/cli

Command-line interface (`nsym` binary) and programmatic workspace planner for Neusym.

> **Status: `plan` (M1), the learning-loop commands `run`, `runs`, `report`, `feedback`, `eval` (M1.5) and the event timeline `events` implemented & verified; `init`, `kit add/remove/upgrade`, `approve`, `restore-clear` and `bench` are planned for later milestones.**

## Usage

After compiling the monorepo (`npm run build`):

```bash
node apps/cli/dist/src/index.js plan examples/demo-product
```

When `<workspace-dir>` is omitted, `nsym plan` defaults to `.`.

## What `nsym plan` Checks

1. Loads `workspace.json` and resolves its `profile` (`test`, `local`, `self-host`, package spec, or relative path).
2. Resolves every listed kit package by package name (no folder scanning), verifies any `@version` range against `kit.json`, and refuses manifest-only scaffolds lacking a runnable `"."` entry point.
3. Runs demand-driven engine selection (`selectNeededEnginePorts`), verifies runnable engine entry points, and validates every selected engine's merged config against its `configSchema`.
4. Loads the contracts its kits and engines declare as dependencies (`@nsym/loader` `loadWorkspaceContracts`). Ports, extension points and events come from each contract package's `contract.json`, and port rules such as `Z9` from the package's `CONTRACT_RULES`. It then runs `@nsym/kernel`'s `planWorkspace` with the platform level policy (`@nsym/contract-levels`, `Z5–Z8`) and the port rules.
5. Validates any listed product packs (`packs`) against workspace `level` (`minLevel`) and bound ports (`needsPorts`), printing a JSON summary (`profile`, `level`, `kits`, `engines`, `authorities`).

## Running and Improving (M1.5)

Every command but `plan` boots the workspace the way a host does—kits and engines by package name, the connectors of its packs registered as tools—runs one command, and stops the kernel. State persists across invocations when the workspace's store is durable (`local` profile, or `bindingOverrides.store` on `@nsym/engine-store-sqlite`).

Events reach their listeners as they are committed (the kernel's automatic delivery). Before printing, a command waits for those deliveries and lists any listener that failed under `event delivery:`, with what happens next: retried, delivered again, or set aside.

| Command | What it does |
|---|---|
| `nsym run <dir> <prompt...> [--session <id>] [--resume <taskId>] [--full] [--json]` | Admits the prompt through `intake` (or `tasks@1` without it) in a session (`--session` joins one; otherwise the run starts its own; a resumed task stays in the session it started in), runs it, and prints the session, the answer, the span tree of admission and run, which share one trace (`guard trigger.admit`, then `task.run` → steps → `model.call` / `tool.call` → guards; `--full` adds every stage), and its `diagnostics` summary. Exit code 0 only when the task completed. A failed model call leaves the run **interrupted** and resumable with `--resume`. |
| `nsym session <dir> <sessionId> [--limit n] [--full] [--json]` | One session from start to end: its summary from `diagnostics` (admissions accepted and refused, tasks, runs and how they ended, model and tool use including work outside runs, cost, feedback), its event timeline, and the span tree of every trace it made. Spans come back from earlier invocations when the telemetry engine can read them (`telemetry-jsonl`, `telemetry-memory`). |
| `nsym sessions <dir> [--limit n] [--json]` | Recorded sessions, most recent first. |
| `nsym events <dir> [--run id] [--task id] [--trace id] [--session id] [--cause eventId] [--type t]... [--after seq] [--limit n] [--json]` | The event log as a timeline (first 200 unless `--limit`; page on with `--after`): each event's type, source, depth, actor, the event that caused it, and its run and task. `--json` adds the payloads. |
| `nsym events <dir> --failures [--json]` | Deliveries that failed: those still retried (holding their listener) and those set aside (dead-lettered). |
| `nsym events <dir> --redeliver [--consumer id] [--seq n]... [--json]` | After fixing the cause, delivers dead-lettered events to their listener again: all of them, one listener's, or the given seqs. A success leaves the list; a failure stays on it with one more attempt counted (exit code 1). |
| `nsym work <dir> [--watch] [--interval ms] [--json]` | With `worker-pool` loaded: runs queued tasks for every tenant until none is left, including tasks that event trigger rules start along the way. Each round delivers events first, which is how new tasks reach the queue. `--watch` keeps polling every `--interval` ms until interrupted. Exit code 1 when a task's retries ran out. |
| `nsym waiting <dir> [--json]` | What waits on a person: pending approvals, operations whose outcome is unknown (`UNKNOWN`, or stuck in `PREPARED`), and failed event deliveries, each with the command that settles it. |
| `nsym status <dir> [--role r]... [--json]` | Depth of the tenant's task queues (ready, leased, dead): the plain `tasks` queue and the queue of every role the workspace's `worker-pool` serves (`allowedRoles`) or its `tasks` kit may create (`allowedCreateRoles`), plus each `--role`. A task whose role no workspace serves waits on its queue for good; a `ready` count that only grows is how that shows. |
| `nsym approve <dir> <approvalId> --as <actorId> [--reason t] [--target-state hash] [--json]` | Approves a pending request for the person `--as` names. Self-approval is refused, as everywhere. The approval issues a single-use grant for exactly the requested call and wakes the task waiting on it; `nsym work` runs it on. A request bound to the state of what its call would change needs `--target-state`: without it the command shows that state as it is now and its hash, to pass back once checked. |
| `nsym reject <dir> <approvalId> --as <actorId> [--reason t] [--json]` | Rejects a pending request. The waiting task wakes and its call is refused. |
| `nsym reconcile <dir> <opKey> <confirmed\|rejected> --as <actorId> [--note t] [--error-code c] [--json]` | Records what happened to an operation whose outcome was unknown, once someone has checked the external system. A task held in `reconciling` goes back to the queue when none of its operations is unresolved. |
| `nsym audit anchor <dir> [--json]` | The head of the tenant's audit chain (`<seq>:<hash>`), once the chain verifies. Keep it where the store's writers cannot reach. |
| `nsym audit verify <dir> [--anchor <seq>:<hash>]... [--json]` | Verifies the audit chain, and that it still holds every anchor given: a rewrite that recomputed every hash and the head inside the store still fails. Exit code 1 when it does not verify. |

`--as` names the person the decision is recorded for (`decidedBy`, `reconciledBy`). The CLI trusts whoever runs it with the workspace, so it has no identity of its own to decide with. `@nsym/server` takes the decider from the caller's token instead.

With `worker-pool` loaded (the demo workspace loads it, with `grants.contextIssuer`), `nsym run` sends the new task through the queue too: the worker runs it as the same actor and in the same trace, and the command waits for it. `--resume` always runs inline.
| `nsym runs <dir> [--run <id>] [--status s] [--category c] [--feedback up\|down] [--limit n] [--shadow] [--json]` | Recorded runs, most recent first (replays are left out unless `--shadow`); `--run` prints one summary with its feedback and its spans. |
| `nsym report <dir> [--by category\|haltCode\|tool\|refusal\|manifest\|model\|defect] [--release <id>] [--shadow] [--json]` | What went wrong, grouped: failure rate, cost, codes and example runs per group. |
| `nsym feedback <dir> (<runId> \| --task <taskId>) <up\|down> [--comment t] [--correction t] [--label l]... [--source person\|scorer]` | Rates a run in the run's session (text redacted through `secrets@1`, and not kept when the run's capture is below `content`) and reports when an auto-capturing `evals` turned it into a case. |
| `nsym eval capture <dir> --suite s (--run r \| --task t) [--expect-includes t]... [--expect-excludes t]... [--expect-status s] [--max-steps n]` | Captures a recorded run as an eval case. |
| `nsym eval run <dir> <suite> [--repeats k] [--json]` | Replays the suite in shadow mode against recorded tool results; exit code 1 when a case regressed. |
| `nsym eval list <dir> [suite] [--json]` | Suites with their last run, or one suite's cases. |
| `nsym eval prune <dir> [--days n] [--json]` | Deletes live runs' tool recordings older than `--days` (default: the `evals` kit's `recordingRetentionDays`); captured cases keep their own copy. |

Options for these commands: `--tenant <id>` (default `default`), `--capture none|metadata|content` (what may be kept of the work the command starts; it only lowers what `workspace.json` `observe` allows), and `--model-turns <file.json>` (a JSON array of turns for a scripted model engine, for offline runs and demos).

## Package Verification (`nsym lock`)

`nsym lock <dir> [--write]` prints the workspace's package digest lock (`PackageDigestLock` JSON): one deterministic digest over every file of each kit, selected engine, contract dependency and pack connector the workspace would load. It reads manifests and files only and imports no package code. `--write` also writes it to `<dir>/nsym.lock.json`.

With a lock in place, every command (`plan` included) checks each package against it before importing it. A package missing from the lock is refused with `PACKAGE_NOT_IN_LOCK`, one whose files changed with `PACKAGE_DIGEST_MISMATCH`, and no code of a refused package runs. Re-run `nsym lock --write` after an intended upgrade.

| Environment variable | Effect |
|---|---|
| `NSYM_PACKAGE_LOCK` | Path to the lock file to verify against. Unset: no digest check. |
| `NSYM_SUPPLY_CHAIN_REGISTRY` | When the workspace loads `supply-chain@1`, the registry name passed to its `checkInstall` for each pack connector. |
| `NSYM_SUPPLY_CHAIN_TENANT_ID` | The tenant whose vetting records `checkInstall` reads (default `default`). |

The programmatic options `packageLockPath`, `supplyChainRegistry` and `supplyChainTenantId` of `openWorkspace` take precedence over these variables.

## Exports & Boundaries

- Exports `planWorkspaceDir`, `runCli`, `openWorkspace`, `executeCommand`, `parseArgs` and the span renderers (`renderSpanTree`, `describeSpan`) from `@nsym/cli`.
- Imports only `core/*` (`@nsym/sdk`, `@nsym/kernel`, `@nsym/loader`) and `contracts/*`—never kit or engine implementation packages.
