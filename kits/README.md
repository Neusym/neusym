# Neusym Kits Catalog

> **Inventory:** **56** built kits + **5** optional scaffolds + **1** shelved (`outbox`) = **62** kits across **9** sections (**44** `Apache-2.0` · **18** Enterprise). Section folders organize the repository only—kits are always loaded by npm package name (`@nsym/kit-<id>`).

| Section | Kit | Status | Edition | Min Level | Provides |
|---|---|---|---|---|---|
| `runtime` | [`cli-executor`](./runtime/cli-executor/README.md) | Built | Apache-2.0 | `draft` | `executor@1` |
| `runtime` | [`convergence`](./runtime/convergence/README.md) | Built | Apache-2.0 | `review` | `convergence@1` |
| `runtime` | [`harness`](./runtime/harness/README.md) | Built | Apache-2.0 | `review` | `executor@1` |
| `runtime` | [`operation-journal`](./runtime/operation-journal/README.md) | Built | Apache-2.0 | `execute` | `operations@1` |
| `runtime` | [`outbox`](./runtime/outbox/README.md) | Shelved | Apache-2.0 | `review` | — |
| `runtime` | [`procedure-executor`](./runtime/procedure-executor/README.md) | Built | Apache-2.0 | `review` | `executor@1` |
| `runtime` | [`resilience`](./runtime/resilience/README.md) | Built | Apache-2.0 | `review` | — |
| `runtime` | [`saga`](./runtime/saga/README.md) | Built | Enterprise | `execute` | `saga@1` |
| `runtime` | [`sandbox`](./runtime/sandbox/README.md) | Built | Apache-2.0 | `draft` | — |
| `runtime` | [`scheduler`](./runtime/scheduler/README.md) | Built | Apache-2.0 | `review` | `scheduler@1`, `timers@1` |
| `runtime` | [`worker-pool`](./runtime/worker-pool/README.md) | Built | Apache-2.0 | `review` | `workers@1` |
| `runtime` | [`working-state`](./runtime/working-state/README.md) | Built | Apache-2.0 | `review` | `working-state@1` |
| `tasks` | [`completion-gate`](./tasks/completion-gate/README.md) | Built | Apache-2.0 | `draft` | — |
| `tasks` | [`event-router`](./tasks/event-router/README.md) | Built | Enterprise | `review` | `event-router@1` |
| `tasks` | [`goals`](./tasks/goals/README.md) | Built | Apache-2.0 | `draft` | `goals@1` |
| `tasks` | [`intake`](./tasks/intake/README.md) | Built | Apache-2.0 | `review` | `intake@1` |
| `tasks` | [`planner`](./tasks/planner/README.md) | Built | Apache-2.0 | `draft` | `planner@1` |
| `tasks` | [`tasks`](./tasks/tasks/README.md) | Built | Apache-2.0 | `review` | `tasks@1` |
| `knowledge` | [`constraints`](./knowledge/constraints/README.md) | Built | Apache-2.0 | `review` | `constraints@1` |
| `knowledge` | [`digital-twin`](./knowledge/digital-twin/README.md) | Optional | Enterprise | `review` | — |
| `knowledge` | [`ingestion`](./knowledge/ingestion/README.md) | Built | Apache-2.0 | `review` | `ingestion@1` |
| `knowledge` | [`knowledge-graph`](./knowledge/knowledge-graph/README.md) | Built | Enterprise | `review` | — |
| `knowledge` | [`lineage`](./knowledge/lineage/README.md) | Built | Enterprise | `review` | `lineage@1` |
| `knowledge` | [`memory`](./knowledge/memory/README.md) | Built | Apache-2.0 | `review` | `memory@1` |
| `knowledge` | [`memory-consolidation`](./knowledge/memory-consolidation/README.md) | Built | Enterprise | `review` | — |
| `knowledge` | [`ontology`](./knowledge/ontology/README.md) | Built | Apache-2.0 | `review` | — |
| `knowledge` | [`retrieval`](./knowledge/retrieval/README.md) | Built | Apache-2.0 | `review` | `retrieval@1` |
| `knowledge` | [`search-graph`](./knowledge/search-graph/README.md) | Built | Enterprise | `review` | — |
| `knowledge` | [`search-keyword`](./knowledge/search-keyword/README.md) | Built | Apache-2.0 | `review` | — |
| `knowledge` | [`search-vector`](./knowledge/search-vector/README.md) | Built | Apache-2.0 | `review` | — |
| `model` | [`model-registry`](./model/model-registry/README.md) | Optional | Enterprise | `review` | — |
| `model` | [`model-router`](./model/model-router/README.md) | Built | Enterprise | `review` | `model-router@1` |
| `model` | [`skills`](./model/skills/README.md) | Built | Apache-2.0 | `review` | `skills@1` |
| `reasoning` | [`reasoner`](./reasoning/reasoner/README.md) | Optional | Enterprise | `review` | — |
| `reasoning` | [`rules`](./reasoning/rules/README.md) | Built | Apache-2.0 | `review` | `rules@1` |
| `reasoning` | [`solver`](./reasoning/solver/README.md) | Optional | Enterprise | `review` | — |
| `reasoning` | [`validators`](./reasoning/validators/README.md) | Built | Apache-2.0 | `draft` | — |
| `permissions` | [`action-gate`](./permissions/action-gate/README.md) | Built | Apache-2.0 | `execute` | `grants@1` |
| `permissions` | [`approvals`](./permissions/approvals/README.md) | Built | Apache-2.0 | `commit` | `approvals@1` |
| `permissions` | [`budget`](./permissions/budget/README.md) | Built | Apache-2.0 | `review` | `budget@1` |
| `permissions` | [`injection-guard`](./permissions/injection-guard/README.md) | Built | Apache-2.0 | `review` | — |
| `permissions` | [`policy-engine`](./permissions/policy-engine/README.md) | Built | Enterprise | `review` | `policy@1` |
| `permissions` | [`reversibility-gate`](./permissions/reversibility-gate/README.md) | Built | Apache-2.0 | `execute` | `reversibility@1` |
| `permissions` | [`supply-chain`](./permissions/supply-chain/README.md) | Built | Enterprise | `review` | `supply-chain@1` |
| `permissions` | [`tenancy`](./permissions/tenancy/README.md) | Built | Apache-2.0 | `review` | `scopes@1`, `dlp@1` |
| `tools` | [`browser-agent`](./tools/browser-agent/README.md) | Optional | Enterprise | `draft` | — |
| `tools` | [`mcp-bridge`](./tools/mcp-bridge/README.md) | Built | Apache-2.0 | `draft` | — |
| `tools` | [`secrets`](./tools/secrets/README.md) | Built | Apache-2.0 | `review` | `secrets@1` |
| `tools` | [`simulation`](./tools/simulation/README.md) | Built | Enterprise | `draft` | — |
| `tools` | [`tool-gateway`](./tools/tool-gateway/README.md) | Built | Apache-2.0 | `review` | `tools@1` |
| `collaboration` | [`a2a-bridge`](./collaboration/a2a-bridge/README.md) | Built | Enterprise | `review` | `a2a@1` |
| `collaboration` | [`artifacts`](./collaboration/artifacts/README.md) | Built | Apache-2.0 | `draft` | `artifacts@1` |
| `collaboration` | [`blackboard`](./collaboration/blackboard/README.md) | Built | Apache-2.0 | `review` | `blackboard@1` |
| `collaboration` | [`delegation`](./collaboration/delegation/README.md) | Built | Apache-2.0 | `review` | `delegation@1` |
| `collaboration` | [`workspace-ui`](./collaboration/workspace-ui/README.md) | Built | Apache-2.0 | `review` | `workspace-ui@1` |
| `assurance` | [`audit-ledger`](./assurance/audit-ledger/README.md) | Built | Apache-2.0 | `execute` | `audit@1` |
| `assurance` | [`diagnostics`](./assurance/diagnostics/README.md) | Built | Apache-2.0 | `review` | `diagnostics@1` |
| `assurance` | [`evals`](./assurance/evals/README.md) | Built | Apache-2.0 | `review` | `evals@1` |
| `assurance` | [`independent-review`](./assurance/independent-review/README.md) | Built | Apache-2.0 | `draft` | `review@1` |
| `assurance` | [`observability`](./assurance/observability/README.md) | Built | Apache-2.0 | `review` | — |
| `assurance` | [`proposals`](./assurance/proposals/README.md) | Built | Enterprise | `review` | `proposals@1` |
| `assurance` | [`release-manager`](./assurance/release-manager/README.md) | Built | Enterprise | `review` | `releases@1` |
