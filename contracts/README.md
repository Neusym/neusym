# Neusym Contracts Catalog

Every built extension point and event is owned by its contract package.

<!-- BEGIN:AUTO:CONTRACTS_CATALOG -->
> **Inventory:** **70** contract packages (all `Apache-2.0`): **15** driver port contracts, **52** kit port contracts, `levels` (`Z5–Z8`), `points`, and `events`.

| Contract | Port | Kind | Rules | Owned Points | Owned Events | Suite |
|---|---|---|---|---|---|---|
| [`a2a`](./a2a/README.md) | `a2a@1` | `kit` | — | — | `a2a.task_dispatched`, `a2a.task_settled` | Yes |
| [`a2a-transport`](./a2a-transport/README.md) | `a2a-transport@1` | `driver` | — | — | — | Yes |
| [`admission`](./admission/README.md) | `admission@1` | `kit` | — | — | `admission.waiting`, `admission.started`, `admission.refused`, `admission.finished` | No |
| [`approvals`](./approvals/README.md) | `approvals@1` | `kit` | — | — | `approval.requested`, `approval.decided`, `approval.expired`, `approval.stale` | Yes |
| [`artifacts`](./artifacts/README.md) | `artifacts@1` | `kit` | — | — | `artifact.created` | Yes |
| [`audit`](./audit/README.md) | `audit@1` | `kit` | — | — | `audit.witness_failed` | Yes |
| [`blackboard`](./blackboard/README.md) | `blackboard@1` | `kit` | — | — | `blackboard.changed`, `blackboard.contract_changed` | Yes |
| [`blobs`](./blobs/README.md) | `blobs@1` | `driver` | — | — | — | Yes |
| [`browser-agent`](./browser-agent/README.md) | `browser-agent@1` | `kit` | — | — | — | Yes |
| [`budget`](./budget/README.md) | `budget@1` | `kit` | — | — | `budget.exceeded`, `budget.threshold_reached`, `kill_switch.changed` | Yes |
| [`bus`](./bus/README.md) | `bus@1` | `driver` | — | — | — | Yes |
| [`choices`](./choices/README.md) | `choices@1` | `kit` | — | — | `choice.requested`, `choice.answered`, `choice.expired` | Yes |
| [`cli-harness`](./cli-harness/README.md) | `cli-harness@1` | `driver` | — | — | — | Yes |
| [`constraints`](./constraints/README.md) | `constraints@1` | `kit` | — | — | `constraints.changed` | Yes |
| [`convergence`](./convergence/README.md) | `convergence@1` | `kit` | — | — | `convergence.stalled` | Yes |
| [`delegation`](./delegation/README.md) | `delegation@1` | `kit` | — | `delegation.spawn` | `delegation.dispute_opened`, `delegation.barrier_timed_out` | Yes |
| [`diagnostics`](./diagnostics/README.md) | `diagnostics@1` | `kit` | — | — | `feedback.recorded`, `defect.tagged`, `defect.recorded`, `run.recovered` | Yes |
| [`digital-twin`](./digital-twin/README.md) | `digital-twin@1` | `kit` | — | — | — | Yes |
| [`dlp`](./dlp/README.md) | `dlp@1` | `kit` | — | — | — | Yes |
| [`embedding`](./embedding/README.md) | `embedding@1` | `driver` | — | — | — | Yes |
| [`evals`](./evals/README.md) | `evals@1` | `kit` | — | — | `eval.completed` | Yes |
| [`event-router`](./event-router/README.md) | `event-router@1` | `kit` | — | — | `route.decided`, `route.ignored`, `route.escalated` | Yes |
| [`events`](./events/README.md) | — | `events` | — | — | `guard.refused`, `bus.dead_lettered`, `operator.acted`, `resilience.breaker_opened`, `resilience.breaker_closed` | No |
| [`executor`](./executor/README.md) | `executor@1` | `kit` | — | `context.build`, `context.delta`, `harness.step` | `model.called`, `model.limit_reached`, `agent.tool_called` | Yes |
| [`goals`](./goals/README.md) | `goals@1` | `kit` | — | — | `goal.revised`, `goal.status_changed` | Yes |
| [`grants`](./grants/README.md) | `grants@1` | `kit` | — | — | `grant.issued`, `grant.revoked`, `standing_seal.changed` | Yes |
| [`harness-refinement`](./harness-refinement/README.md) | `harness-refinement@1` | `kit` | `Z15` | — | `harness.refined`, `harness.reverted` | Yes |
| [`identity`](./identity/README.md) | `identity@1` | `driver` | — | — | — | Yes |
| [`ingestion`](./ingestion/README.md) | `ingestion@1` | `kit` | — | — | `source.changed` | Yes |
| [`intake`](./intake/README.md) | `intake@1` | `kit` | — | `trigger.admit` | `intake.accepted`, `intake.rejected`, `external.event.received` | Yes |
| [`jobs`](./jobs/README.md) | `jobs@1` | `kit` | — | — | — | No |
| [`levels`](./levels/README.md) | — | `levels` | `Z5`, `Z6`, `Z7`, `Z8` | — | — | No |
| [`lineage`](./lineage/README.md) | `lineage@1` | `kit` | — | — | `derived.invalidated` | Yes |
| [`mcp-transport`](./mcp-transport/README.md) | `mcp-transport@1` | `driver` | — | — | `mcp.schema_drift` | Yes |
| [`memory`](./memory/README.md) | `memory@1` | `kit` | `Z14` | `memory.admit` | `memory.changed` | Yes |
| [`model`](./model/README.md) | `model@1` | `driver` | — | — | — | Yes |
| [`model-registry`](./model-registry/README.md) | `model-registry@1` | `kit` | — | — | `model.registry_changed` | Yes |
| [`model-router`](./model-router/README.md) | `model-router@1` | `kit` | — | — | `model.route_fallback` | Yes |
| [`notifier`](./notifier/README.md) | `notifier@1` | `driver` | — | — | — | Yes |
| [`operations`](./operations/README.md) | `operations@1` | `kit` | — | — | `operation.changed` | Yes |
| [`planner`](./planner/README.md) | `planner@1` | `kit` | — | — | `plan.step_failed`, `plan.completed`, `plan.budget_exhausted` | Yes |
| [`points`](./points/README.md) | — | `points` | — | — | — | No |
| [`policy`](./policy/README.md) | `policy@1` | `kit` | `Z13`, `Z14` | — | `policy.changed`, `policy.shadow_evaluated` | Yes |
| [`proposals`](./proposals/README.md) | `proposals@1` | `kit` | — | — | `proposal.changed` | Yes |
| [`queue`](./queue/README.md) | `queue@1` | `driver` | — | — | — | Yes |
| [`reasoner`](./reasoner/README.md) | `reasoner@1` | `kit` | — | — | — | Yes |
| [`redactor`](./redactor/README.md) | `redactor@1` | `kit` | — | — | — | Yes |
| [`releases`](./releases/README.md) | `releases@1` | `kit` | — | — | `release.changed` | Yes |
| [`retrieval`](./retrieval/README.md) | `retrieval@1` | `kit` | `Z11`, `Z12` | `retrieval.search` | — | Yes |
| [`reversibility`](./reversibility/README.md) | `reversibility@1` | `kit` | — | — | `reversibility.evaluated` | Yes |
| [`review`](./review/README.md) | `review@1` | `kit` | — | — | `review.completed`, `review.disagreed` | Yes |
| [`rules`](./rules/README.md) | `rules@1` | `kit` | — | — | `rules.changed` | Yes |
| [`runner`](./runner/README.md) | `runner@1` | `driver` | — | — | — | Yes |
| [`saga`](./saga/README.md) | `saga@1` | `kit` | — | — | `saga.changed`, `saga.compensation_failed` | Yes |
| [`scheduler`](./scheduler/README.md) | `scheduler@1` | `kit` | `Z10` | — | `schedule.tick` | Yes |
| [`scopes`](./scopes/README.md) | `scopes@1` | `kit` | — | — | `scope.revoked` | Yes |
| [`search-index`](./search-index/README.md) | `search-index@1` | `driver` | — | — | — | Yes |
| [`secrets`](./secrets/README.md) | `secrets@1` | `kit` | — | — | — | Yes |
| [`skills`](./skills/README.md) | `skills@1` | `kit` | — | — | — | Yes |
| [`solver`](./solver/README.md) | `solver@1` | `kit` | — | — | — | Yes |
| [`store`](./store/README.md) | `store@1` | `driver` | `Z9` | — | — | Yes |
| [`supply-chain`](./supply-chain/README.md) | `supply-chain@1` | `kit` | — | `package.install` | — | Yes |
| [`tasks`](./tasks/README.md) | `tasks@1` | `kit` | — | `output.release`, `task.complete` | `signal.resolved`, `task.changed` | Yes |
| [`telemetry`](./telemetry/README.md) | `telemetry@1` | `driver` | — | — | — | Yes |
| [`timers`](./timers/README.md) | `timers@1` | `kit` | — | — | — | No |
| [`tools`](./tools/README.md) | `tools@1` | `kit` | — | `action.authorize`, `action.execute` | `action.completed` | Yes |
| [`vault`](./vault/README.md) | `vault@1` | `driver` | — | — | — | Yes |
| [`workers`](./workers/README.md) | `workers@1` | `kit` | — | — | — | No |
| [`working-state`](./working-state/README.md) | `working-state@1` | `kit` | — | — | — | Yes |
| [`workspace-ui`](./workspace-ui/README.md) | `workspace-ui@1` | `kit` | — | — | — | Yes |
<!-- END:AUTO:CONTRACTS_CATALOG -->
