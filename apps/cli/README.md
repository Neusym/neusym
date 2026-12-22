# @neusym/cli

Command-line interface (`neusym` binary) and programmatic workspace runner/planner for Neusym.

> **Status: Complete across all 5 authority levels (`empty` → `commit`), declarative YAML/JSON workspaces & Domain Packs, package/domain digest locking with optional Ed25519 signing (`neusym lock`), kit data schema migrations (`neusym migrate`), kit scaffolding, verification & signed-registry install (`neusym kit`), observation & sessions, human approvals & operation reconciliation, hash-chained audit verification, proposals & releases, memory governance, kill switch, retention pruning, and dry-run simulation.**

## Usage

After compiling the monorepo (`npm run build`), or via `npx neusym` when installed as an npm dependency:

```bash
node apps/cli/dist/src/index.js plan examples/demo-product
```

When `<workspace-dir>` is omitted, `neusym plan` defaults to `.`. Workspaces may use either `workspace.yaml` or `workspace.json`.

## What `neusym plan` Checks

1. Loads `workspace.yaml` / `workspace.json`, validates `observe` settings, and resolves `profile` (`test`, `local` from `@neusym/profiles`, `self-host` from `@neusym/profiles-ee` when installed, package spec, or relative path).
2. Resolves every listed kit package by package name (zero folder scanning), verifies `@version` ranges against `kit.json`, and refuses manifest-only scaffolds lacking a runnable `"."` entry point.
3. Runs demand-driven driver selection (`selectNeededDriverPorts`), verifies runnable driver entry points, and validates every selected driver's merged config against its `configSchema`.
4. Loads declared contract dependencies (`@neusym/loader` `loadWorkspaceContracts`, including `CONTRACT_RULES` such as `Z9–Z14`) and runs `@neusym/kernel`'s `planWorkspace` with `@neusym/contract-levels` (`Z5–Z8`).
5. Resolves and validates declarative Domain Packs (`packs`, `domain` YAML files, and tenant `seeds`), checks `neusym.lock.json` when `NEUSYM_PACKAGE_LOCK` is set (and its Ed25519 signature when `NEUSYM_TRUSTED_PUBKEYS` is set), and prints a JSON summary (`profile`, `level`, `kits`, `drivers`, `authorities`).

## Complete Command Reference

Every command except `plan`, `lock`, `kit`, `migrate` and `db migrate` boots the workspace (applying pending kit data schema migrations for the `--tenant` before kits start, then the domain seeds, except `seeds`, which compares and applies them itself), registers pack connectors, runs one command, settles automatic event deliveries (printing any delivery failures), and stops cleanly. State persists across invocations on durable stores (`local` profile or `store-sqlite` / `store-postgres`).

### Workspace Planning, Execution & Workers
| Command | What it does |
|---|---|
| `neusym plan <dir>` | Validates workspace config, kits, drivers, contracts, packs, seeds, and level sockets (`Z1–Z14`). |
| `neusym lock <dir> [--write] [--sign-key <pemPath\|env:VAR>] [--key-id <id>]` | Computes deterministic SHA-256 digests over every loaded kit, driver, contract, connector, and declarative domain asset; `--sign-key` adds an Ed25519 `signature` (key from a PEM file or an environment variable; `--key-id` names it, default `key_<hash>` derived from the public key); `--write` saves `<dir>/neusym.lock.json`. |
| `neusym db migrate <dir>` | Brings the database up to date for the workspace and exits `0`: opening each bound driver runs its schema migrations (the Postgres store, bus, queue and search index, each under an advisory lock, so replicas starting together are safe), and booting the kernel registers every kit's collections and indexes. Event delivery stays off, no kit data migration runs and no domain seed is applied. Prints JSON (`migrated`, `level`, `drivers` by port). Run it before a new version starts, as the Helm chart's pre-upgrade job does. |
| `neusym migrate <dir> [--dry-run \| --apply] [--tenant id]` | Boots the workspace without automatic boot migrations or domain seeds (the next command applies the seeds, to migrated data), then plans (`--dry-run`) or applies (default) the data schema migrations of every kit declaring `dataSchemaVersion` for one tenant, printing JSON (`tenantId`, `dryRun`, `migrations`). |
| `neusym kit init <section>/<kit-id> [--dir <rootDir>] [--description <text>]` | Scaffolds `<rootDir>/kits/<section>/<kit-id>/` (`kit.json`, `package.json` named `@neusym/kit-<kit-id>`, `tsconfig.json`, `src/index.ts`, and a `bootKitInIsolation` test) and prints `kitDir`, `packageName`, `id` and `section` as JSON. `<kit-id>` is lowercase kebab-case words starting with a letter (it also names the generated exports). The `package.json` carries a `description` (`--description`, or one naming the kit) and, when `<rootDir>/package.json` names its `repository`, the `repository`, `homepage` and `bugs` that `npm run check:licensing` requires. When `<rootDir>` has a `tsconfig.base.json` (as this repository does) the kit's `tsconfig.json` extends it and references the projects it builds against; elsewhere it stands alone, with the compiler options inline and `@types/node` in `devDependencies`. |
| `neusym kit verify <kitDir>` | Checks a kit package: `kit.json`, `package.json` and `src/index.ts` exist, the package name ends in `kit-<id>` and exports `./kit.json`, `src/index.ts` has a default export and at most 500 lines, `configSchema` defaults validate, and dependencies are only `@neusym/sdk`, `@neusym/contract-*` and `@neusym/lib-*` (the packages a kit may import). Exits 1 with the errors as JSON. |
| `neusym kit search <query> --registry <registry-index.json>` | Matches a `neusym-kit-registry-v1` index by name, description, or provided port after verifying it: with `NEUSYM_TRUSTED_PUBKEYS` set the index must carry a valid Ed25519 signature from one of those keys; without it, a signed index is refused (`REGISTRY_SIGNATURE_INVALID`). |
| `neusym kit add <pkg[@version]> [workspaceDir] [--registry <file>] [--isolate]` | Adds the kit to the workspace file's `kits` (`workspace.json`, `.yaml` or `.yml`: a YAML file is edited where it lists the kits and the isolation, keeping its comments, and an edit that would not read back as intended is refused, leaving the file as it was), in place of another version of the same package if one is listed. With `--registry`, the version comes from the verified index (`KIT_NOT_IN_REGISTRY` when the package is not listed, or a requested version is not the listed one), and the package installed where the workspace loads it from must have the index's `digestSha256` (its digest as `neusym lock` computes it, `sha256:<hex>` or the bare hex; `KIT_DIGEST_MISMATCH` otherwise, and nothing is written). `--isolate` sets `isolation.<kit-id>: "worker"`, with the id the installed package's `kit.json` declares. Both need the package installed (`KIT_NOT_INSTALLED`). |
| `neusym run <dir> <prompt...> [--session <id>] [--resume <taskId>] [--agent-def <id> \| --agent <name>] [--role <r>] [--goal <id>] [--procedure-input <json\|@file>] [--full] [--json]` | Admits and runs a prompt (through `worker-pool` when loaded), printing session id, answer, span tree (`--full` includes every stage), and diagnostics summary. `--agent-def` pins an exact agent definition; `--agent` names one, and the run uses that name's active definition (or its canary's candidate) when it starts. `--procedure-input` passes the task's procedure input (inline JSON, or `@path` to a JSON/YAML file). Interrupted runs resume via `--resume`. |
| `neusym cancel <dir> <taskId> [--reason text] [--as actorId] [--json]` | Halts an open task with `TASK_CANCELLED` (refuses tasks already in a terminal status). |
| `neusym tasks <dir> [--status s] [--goal id] [--role r] [--limit n] [--include-trials] [--json]` | Lists tenant tasks with optional status, goal, role, and limit filters. |
| `neusym work <dir> [--watch] [--interval ms] [--json]` | Runs the worker loop's tick (`runWorkerSweepTick` from `@neusym/operator`, as `neusym-server`'s worker loop does) until quiet: delivers pending events, fires due timers (`timers@1`), sweeps `UNKNOWN` operations (`operations@1`) and stalled saga compensations (`saga@1`) of the `--tenant` and of every tenant the store has events for, and runs queued tasks and deferred kit jobs (`jobs@1`) across all tenants, listing each task and kit job run. `--watch` keeps going, polls every `--interval` ms (default 1000) when idle, wakes at once when a task is queued (`queue@1` `subscribe`), and stops after the current batch on Ctrl-C or SIGTERM. Exits 1 when a task or kit job gave up (it is dead) or a tenant's sweep failed. |
| `neusym status <dir> [--role r]... [--json]` | Reports queue depths (`ready`, `leased`, `dead`) for the default `tasks` queue, the roles the workspace configures (`allowedRoles` of the kit providing `workers@1`, `allowedCreateRoles` of the kit providing `tasks@1`), and any `--role`. |
| `neusym waiting <dir> [--json]` | Lists everything waiting on a person: pending approvals, unresolved `UNKNOWN`/`PREPARED` operations, and failed event deliveries, with copy-paste commands to settle each. |
| `neusym notices list <dir> [--status pending\|acknowledged] [--kind k] [--json]` | Lists the tenant's notices (approvals asked for, alerts, escalations), oldest first, from a notifier whose inbox outlives the process (`notifier-file`, bound by `local`). With `notifier-cli`, whose inbox lives in one process's memory, it fails and says so. |
| `neusym notices ack <dir> <noticeId> [--json]` | Acknowledges one notice; fails when it was already acknowledged (by anyone, in any process) or is not there. |

### Observation, Sessions, Events & Diagnostics
| Command | What it does |
|---|---|
| `neusym runs <dir> [--run <id>] [--status s] [--category c] [--feedback up\|down] [--limit n] [--shadow] [--json]` | Lists recorded runs most recent first (`--run` prints one summary with feedback and spans). |
| `neusym report <dir> [--by category\|haltCode\|tool\|refusal\|manifest\|model\|defect\|capability_gap] [--release <id>] [--shadow] [--json]` | Groups failures, refusals, costs, tagged defects, or capability gaps with rates and example run ids. |
| `neusym feedback <dir> (<runId> \| --task <taskId>) <up\|down> [--comment t] [--correction t] [--label l]... [--source person\|scorer]` | Records redacted feedback in the run's session (triggering auto-capture when configured). |
| `neusym session <dir> <sessionId> [--limit n] [--full] [--json]` | Shows a session's full diagnostics summary, event timeline, and span trees. |
| `neusym sessions <dir> [--limit n] [--json]` | Lists recorded sessions, most recent first. |
| `neusym events <dir> [--run id] [--task id] [--trace id] [--session id] [--cause id] [--type t]... [--after seq] [--limit n] [--json]` | Streams the kernel-stamped event timeline (`--json` includes payloads). |
| `neusym events <dir> --failures [--json]` | Lists retrying and dead-lettered event deliveries. |
| `neusym events <dir> --redeliver [--consumer id] [--seq n]... [--json]` | Re-delivers dead-lettered events once their underlying cause is resolved. |

### Approvals, Operations & Audit
| Command | What it does |
|---|---|
| `neusym approve <dir> <approvalId> --as <actorId> [--reason t] [--target-state hash] [--json]` | Approves a pending bound request (self-approval refused), issuing a single-use grant and waking the waiting task. Prompts with current live state and hash if target-state binding is required. |
| `neusym reject <dir> <approvalId> --as <actorId> [--reason t] [--json]` | Rejects a pending request (recording rejection reason as feedback) and wakes the task with a refusal. |
| `neusym reconcile <dir> <opKey> <confirmed\|rejected> --as <actorId> [--note t] [--error-code c] [--json]` | Settles an `UNKNOWN` or stuck `PREPARED` operation after checking the external system, returning `reconciling` tasks to `queued`. |
| `neusym audit anchor <dir> [--json]` | Verifies the tenant audit chain and prints its `<seq>:<hash>` head anchor for external witness storage. |
| `neusym audit witness <dir> [--out <file>] [--json]` | Anchors the verified chain head outside the store (`audit@1` `anchorWitness`, to `blobs@1` and/or `notifier@1`) and prints the `<tenantId>:<seq>:<hash>:<timestamp>` witness; `--out` writes it to a file. |
| `neusym env plan\|lock\|up\|down\|status <environment-file> [--write] [--json]` | Several workspaces as one environment ([schemas/environment.schema.json](../../schemas/environment.schema.json)): `plan` plans every member and checks they share one store, bus and queue, run at most one server, serve each worker role once (unless `sharedRoles`) and every reviewer role, seed nothing twice with different content, give every member that runs agents a `releases@1` provider when any member starts canaries, and serve eval trials at `draft` or below; `lock` locks every member; `up` starts each member that is not running as its own process (server first, with its env file, a pid file and a log in the run folder), `down` stops them, `status` shows pid, uptime and whether the server answers. Never prints an env file's values or a connection string. |
| `neusym audit decisions <dir> [--rule <id>] [--json]` | Lists the approval decisions in the audit chain and who made each: a person, or a decision rule (`rule:<id>`, see `approvals` `decisionRules`); `--rule` keeps one rule's. |
| `neusym audit verify <dir> [--anchor <seq>:<hash>]... [--witness <file>]... [--json]` | Verifies the FIPS 180-4 SHA-256 audit chain and checks every supplied external anchor and witness file (canonical text or JSON record). |

### Evals, Proposals, Releases & Simulation
| Command | What it does |
|---|---|
| `neusym eval capture <dir> --suite s (--run r \| --task t) [--expect-includes t]... [--expect-excludes t]... [--expect-status s] [--max-steps n]` | Captures a recorded live run into a replay eval suite. |
| `neusym eval run <dir> <suite> [--repeats k] [--session id] [--json]` | Replays a suite in shadow mode (`pass rate`, `pass^k`, fixed/regressed cases, cost comparison). |
| `neusym eval list <dir> [suite] [--json]` | Lists suites with their latest run, or cases within one suite. |
| `neusym eval prune <dir> [--days n] [--json]` | Deletes old live tool recordings while preserving captured suite cases. |
| `neusym eval configure <dir> <suite> [--kind replay\|trial] [--held-out] [--lock] [--description t] [--json]` | Sets a suite's kind and its one-way `heldOut` / `locked` flags. |
| `neusym eval trial-add <dir> --suite s (--file case.json\|yaml \| --name n --prompt p (--expect-status s \| --expect-includes t \| --expect-excludes t)...) [--json]` | Adds a live trial case (at least one expectation is required). |
| `neusym eval trial-start <dir> <suite> --max-cost usd [--repeats k] [--agent-def id] [--target-kind k --target-id id] [--pair-with id \| --pair-with-target-kind k --pair-with-target-id id] [--json]` | Starts a metered live trial run, pinning a candidate agent definition or skill/rule-table/model-route version on the trial tasks. |
| `neusym eval trial-status\|trial-cancel <dir> <evalRunId> [--json]` | Reads or cancels a trial run. |
| `neusym defects define\|tag\|list <dir> ...` | Manages the defect taxonomy and tags runs with defects. |
| `neusym proposals list\|get\|draft\|reject <dir> ...` | Lists, inspects diffs of, drafts (from corrections and/or defects; `--target-kind agent_def\|skill\|rule_table\|model_route\|constraint_set`, `--target-name`, `--auto-route`, `--trial-max-cost`), or rejects versioned proposals. |
| `neusym releases list\|get\|evaluate\|promote\|rollback\|revoke\|canary <dir> ...` | Manages release candidates, evaluates against held-out replay/trial suites, and promotes (`--allow-cost-increase`, `--bootstrap`), rolls back, or revokes releases; `canary start <releaseId>` (`--stages`, `--min-samples`, `--max-error-delta`, `--max-cost-ratio`, `--auto-promote`), `canary status <name>` and `canary abort <name> --reason` run a staged rollout. |
| `neusym simulate <dir> (--file <candidates.json> [--id id] [--goal id] [--goal-revision n] \| --get <id>) [--as actorId] [--json]` | Runs dry-run candidate trajectory simulations without live writes, approvals, or live budget consumption. |

### Memory Governance, Kill Switch & Retention
| Command | What it does |
|---|---|
| `neusym memory claims\|verify\|invalidate\|export <dir> ...` | Queries `fact`/`episode`/`preference` claims, verifies or invalidates candidates (`Z14`), or exports the audit Markdown mirror. |
| `neusym kill-switch status\|on\|off <dir> [--as actorId] [--reason text] [--json]` | Inspects or toggles the tenant emergency kill switch. |
| `neusym budget status\|set <dir> --scope <id> [--max-cost usd] [--max-tokens n] [--max-steps n] [--max-actions n] [--max-duration-ms ms]` | Reads a scope ledger, or sets its limits (at least one; setting replaces all limits). |
| `neusym grants list\|issue\|revoke\|seal\|unseal <dir> ...` | Lists, issues and revokes execution grants and standing seals (seals never cover `commit`). |
| `neusym blackboard leases\|contracts\|notes <dir> ...` | Lists active path/symbol leases, frozen contracts, and shared discovery notes (`symbol_map`, `constraint`, `interface_spec`, `discovery`). |
| `neusym sagas list\|get\|compensate\|resume-stalled <dir> ...` | Lists, inspects, or triggers reverse-order compensation on durable sagas; `resume-stalled [--limit n]` takes over `compensating` sagas whose lease expired (`saga@1`, Enterprise). |
| `neusym a2a card\|exchanges <dir> ...` | Inspects the local A2A v1.0 Agent Card and inbound/outbound peer exchanges (`a2a@1`, Enterprise). |
| `neusym reviews list\|request\|resolve <dir> ...` | Lists, initiates, or resolves context-isolated independent reviews (`review@1`). |
| `neusym choices list\|show\|answer <dir> ...` | Lists and shows choice requests (`choices@1`), and answers one as the `--as` actor (`--option <id>`, optional `--note`). |
| `neusym constraints list\|register\|activate <dir> ...` | Lists, registers, and activates versioned deterministic constraint sets (`constraints@1`). While `releases@1` is loaded, `activate` and `register --activate` are refused with `RELEASE_GATE_REQUIRED`: a version goes live by promoting a release. |
| `neusym convergence show\|reset <dir> <scopeId> [--as actorId]` | Inspects or resets stage-aware convergence stagnation state (`convergence@1`). |
| `neusym reversibility list\|upsert <dir> ...` | Lists or upserts 3-tier undo-price reversibility policies (`reversibility@1`). |
| `neusym seeds status <dir>\|<environment-file> [--json] [--fail-on-drift]` | Compares the seeds the workspace declares with what the `--tenant`'s store holds, without seeding (it writes nothing). Seeds only add at start, so a changed seed file changes nothing in a store that holds the old entry: each entry that differs is listed by kind, id and state (`changed`, with the fields that differ, never a value; `inactive`, the declared version is stored but another is active; `revoked`, never issued again; `absent`, the next start adds it), and any agent definition key no agent definition has (a misspelt `efort:`) is named. `--fail-on-drift` exits 1 when an entry differs (`absent` does not count). `neusym work` and `neusym-server` print one line at start when seeds differ. Given an environment file (`neusym env`), it reports every member, each with its own env file. |
| `neusym seeds apply <dir> --only <kind>:<id>... --as <actorId> --reason <text> [--json]` | Makes the store match the declaration for the named entries only. Kinds: `agent-def`, `skill`, `rule-table`, `model-route`, `constraint-set` (the declared version goes live, through a release candidate and its promotion while `releases@1` is loaded, so its gate applies and the entry stays `pending` until it passes), `policy-rule`, `reversibility-policy`, `defect-definition`, `standing-seal` (replaced under the same id), `budget-scope` (limits set, what was spent kept), `grant` and `actor-scope` (only added when absent: a revoked entry is never brought back, and one that differs is refused: declare it under a new id). An entry already as declared is left alone, so a second apply changes nothing; an apply that wrote is recorded as an `operator.acted` event with the ids, outcomes and reason. Exits 1 when an entry was refused or is pending. There is no route for it. |
| `neusym goals create\|list\|get <dir> ...` · `neusym plans create\|list\|get\|status <dir> ...` | Creates and inspects goals and their plans (`goals create --label key=value`, repeatable, sets labels and `goals list --label key=value` filters by them; `plans create --file [--continue-on-step-failure]` takes steps with `procedureInput`). |
| `neusym retention prune <dir> (--days <n> \| --before <iso>) [--target tasks\|feedback\|evals\|events]... [--json]` | Prunes old terminal tasks, raw feedback, recordings, and events per tenant while preserving summaries and `audit-ledger`. |

**Global Options (all commands except `plan`, `lock`, `kit` and `db migrate`, which refuses them; `migrate` ignores `--model-turns`):**
- `--tenant <id>` (default `default`)
- `--capture none|metadata|content` (only lowers the workspace/tenant ceiling)
- `--model-turns <file.json|yaml>` (scripted model turns for offline runs and demos)

## Package Verification (`neusym lock`)

`neusym lock <dir> [--write]` hashes every regular file of each loaded kit, driver, contract dependency, connector, and declarative domain asset without importing any package code. `--sign-key <pemPath|env:VAR>` signs the lock with an Ed25519 private key.

| Environment variable | Effect |
|---|---|
| `NEUSYM_PACKAGE_LOCK` | Path to `neusym.lock.json`. Refuses unlisted (`PACKAGE_NOT_IN_LOCK`) or modified (`PACKAGE_DIGEST_MISMATCH` / `DOMAIN_FILE_DIGEST_MISMATCH`) packages and assets before import. |
| `NEUSYM_TRUSTED_PUBKEYS` | Trusted Ed25519 public keys (`<keyId>=<key>;...` or a JSON object). When set, `plan` and every workspace command require a `NEUSYM_PACKAGE_LOCK` lock signed by one of them (`PACKAGE_UNTRUSTED` / `SIGNATURE_INVALID`); `neusym kit search\|add --registry` verify the registry index against them. |
| `NEUSYM_SUPPLY_CHAIN_REGISTRY` | Registry name passed to `supply-chain@1.checkInstall` for pack connectors. |
| `NEUSYM_SUPPLY_CHAIN_TENANT_ID` | Tenant whose vetting records `checkInstall` reads (default `default`). |

Programmatic options (`packageLockPath`, `trustedPublicKeys`, `supplyChainRegistry`, `supplyChainTenantId`) on `openWorkspace` take precedence over environment variables.

## Exports & Boundaries

- License: `Apache-2.0`
- Exports `planWorkspaceDir`, `runCli`, `openWorkspace`, `executeCommand`, `parseArgs`, `USAGE`, `defaultFallbackRoot`, span renderers (`renderSpanTree`, `describeSpan`), and the kit tooling behind `neusym kit` (`scaffoldKitPackage`, `verifyKitDirectory`, `verifyKitRegistrySignature`, `canonicalKitRegistryPayload`, `runKitCliSubcommand`).
- Packages a workspace does not install itself (its profile, kits, drivers) are resolved from `@neusym/cli`'s own package folder (`defaultFallbackRoot`, found by its `package.json`), so the `neusym` bin works from a checkout and when installed, also with its dependencies nested in its own `node_modules`.
- Imports only `core/*` (`@neusym/sdk`, `@neusym/kernel`, `@neusym/loader`, `@neusym/operator`) and `contracts/*`—never kit or driver implementation packages.
