# Neusym Contracts Catalog

> **Inventory:** **51** built contract packages (all `Apache-2.0`): **14** engine port contracts, **34** kit port contracts, `levels` (`Z5–Z8`), `points`, and `events`. Every built extension point and event is owned by its contract package.

| Contract | Port | Kind | Rules | Owned Points | Owned Events | Suite |
|---|---|---|---|---|---|---|
| [`approvals`](./approvals/README.md) | `approvals@1` | `kit` | — | — | — | Yes |
| [`artifacts`](./artifacts/README.md) | `artifacts@1` | `kit` | — | — | — | Yes |
| [`audit`](./audit/README.md) | `audit@1` | `kit` | — | — | — | Yes |
| [`blackboard`](./blackboard/README.md) | `blackboard@1` | `kit` | — | — | `blackboard.changed` | Yes |
| [`blobs`](./blobs/README.md) | `blobs@1` | `engine` | — | — | — | Yes |
| [`budget`](./budget/README.md) | `budget@1` | `kit` | — | — | `budget.exceeded`, `kill_switch.changed` | Yes |
| [`bus`](./bus/README.md) | `bus@1` | `engine` | — | — | — | Yes |
| [`cli-harness`](./cli-harness/README.md) | `cli-harness@1` | `engine` | — | — | — | Yes |
| [`delegation`](./delegation/README.md) | `delegation@1` | `kit` | — | `delegation.spawn` | — | Yes |
| [`diagnostics`](./diagnostics/README.md) | `diagnostics@1` | `kit` | — | — | `feedback.recorded` | Yes |
| [`dlp`](./dlp/README.md) | `dlp@1` | `kit` | — | — | — | Yes |
| [`embedding`](./embedding/README.md) | `embedding@1` | `engine` | — | — | — | Yes |
| [`evals`](./evals/README.md) | `evals@1` | `kit` | — | — | `eval.completed` | Yes |
| [`events`](./events/README.md) | `—` | `events` | — | — | `guard.refused` | No |
| [`executor`](./executor/README.md) | `executor@1` | `kit` | — | `context.build`, `harness.step` | `model.called` | Yes |
| [`goals`](./goals/README.md) | `goals@1` | `kit` | — | — | `goal.revised` | Yes |
| [`grants`](./grants/README.md) | `grants@1` | `kit` | — | — | `grant.issued`, `grant.revoked`, `standing_seal.changed` | Yes |
| [`identity`](./identity/README.md) | `identity@1` | `engine` | — | — | — | Yes |
| [`index`](./index/README.md) | `index@1` | `engine` | — | — | — | Yes |
| [`ingestion`](./ingestion/README.md) | `ingestion@1` | `kit` | — | — | `source.changed` | Yes |
| [`intake`](./intake/README.md) | `intake@1` | `kit` | — | `trigger.admit` | `intake.accepted`, `intake.rejected` | Yes |
| [`levels`](./levels/README.md) | `—` | `levels` | `Z5`, `Z6`, `Z7`, `Z8` | — | — | No |
| [`lineage`](./lineage/README.md) | `lineage@1` | `kit` | — | — | `derived.invalidated` | Yes |
| [`mcp-transport`](./mcp-transport/README.md) | `mcp-transport@1` | `engine` | — | — | — | Yes |
| [`memory`](./memory/README.md) | `memory@1` | `kit` | `Z14` | `memory.admit` | `memory.changed` | Yes |
| [`model`](./model/README.md) | `model@1` | `engine` | — | — | — | Yes |
| [`model-router`](./model-router/README.md) | `model-router@1` | `kit` | — | — | `model.route_fallback` | Yes |
| [`notifier`](./notifier/README.md) | `notifier@1` | `engine` | — | — | — | Yes |
| [`operations`](./operations/README.md) | `operations@1` | `kit` | — | — | `operation.changed` | Yes |
| [`planner`](./planner/README.md) | `planner@1` | `kit` | — | — | — | Yes |
| [`points`](./points/README.md) | `—` | `points` | — | — | — | No |
| [`policy`](./policy/README.md) | `policy@1` | `kit` | `Z13`, `Z14` | — | — | Yes |
| [`proposals`](./proposals/README.md) | `proposals@1` | `kit` | — | — | `proposal.changed` | Yes |
| [`queue`](./queue/README.md) | `queue@1` | `engine` | — | — | — | Yes |
| [`releases`](./releases/README.md) | `releases@1` | `kit` | — | — | `release.changed` | Yes |
| [`retrieval`](./retrieval/README.md) | `retrieval@1` | `kit` | `Z11`, `Z12` | `retrieval.search` | — | Yes |
| [`rules`](./rules/README.md) | `rules@1` | `kit` | — | — | — | Yes |
| [`runner`](./runner/README.md) | `runner@1` | `engine` | — | — | — | Yes |
| [`scheduler`](./scheduler/README.md) | `scheduler@1` | `kit` | `Z10` | — | — | Yes |
| [`scopes`](./scopes/README.md) | `scopes@1` | `kit` | — | — | `scope.revoked` | Yes |
| [`secrets`](./secrets/README.md) | `secrets@1` | `kit` | — | — | — | Yes |
| [`skills`](./skills/README.md) | `skills@1` | `kit` | — | — | — | Yes |
| [`store`](./store/README.md) | `store@1` | `engine` | `Z9` | — | — | Yes |
| [`supply-chain`](./supply-chain/README.md) | `supply-chain@1` | `kit` | — | `package.install` | — | Yes |
| [`tasks`](./tasks/README.md) | `tasks@1` | `kit` | — | `output.release`, `task.complete` | `signal.resolved`, `task.changed` | Yes |
| [`telemetry`](./telemetry/README.md) | `telemetry@1` | `engine` | — | — | — | Yes |
| [`timers`](./timers/README.md) | `timers@1` | `kit` | — | — | — | No |
| [`tools`](./tools/README.md) | `tools@1` | `kit` | — | `action.authorize`, `action.execute` | `action.completed` | Yes |
| [`vault`](./vault/README.md) | `vault@1` | `engine` | — | — | — | Yes |
| [`workers`](./workers/README.md) | `workers@1` | `kit` | — | — | — | No |
| [`workspace-ui`](./workspace-ui/README.md) | `workspace-ui@1` | `kit` | — | — | — | Yes |
