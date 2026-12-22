# Neusym Kits Catalog

Kits are the parts an environment is built from. Each kit adds one rule or capability (approvals, budgets, a journal, memory, evals, and so on), and a workspace lists only the kits its environment needs. See [What an Environment Is](../README.md#what-an-environment-is).

Section folders organize the repository only—kits are always loaded by npm package name (`@neusym/kit-<id>`).

<!-- BEGIN:AUTO:KITS_CATALOG -->
> **Inventory:** **47** built kits = **47** kits across **8** sections (all `Apache-2.0`).

| Section | Kit | Status | Edition | Min Level | Provides |
|---|---|---|---|---|---|
| `runtime` | [`cli-executor`](./runtime/cli-executor/README.md) | Built | Apache-2.0 | `draft` | `executor@1` |
| `runtime` | [`convergence`](./runtime/convergence/README.md) | Built | Apache-2.0 | `review` | `convergence@1` |
| `runtime` | [`harness`](./runtime/harness/README.md) | Built | Apache-2.0 | `review` | `executor@1` |
| `runtime` | [`operation-journal`](./runtime/operation-journal/README.md) | Built | Apache-2.0 | `execute` | `operations@1` |
| `runtime` | [`procedure-executor`](./runtime/procedure-executor/README.md) | Built | Apache-2.0 | `review` | `executor@1` |
| `runtime` | [`resilience`](./runtime/resilience/README.md) | Built | Apache-2.0 | `review` | — |
| `runtime` | [`sandbox`](./runtime/sandbox/README.md) | Built | Apache-2.0 | `draft` | — |
| `runtime` | [`scheduler`](./runtime/scheduler/README.md) | Built | Apache-2.0 | `review` | `scheduler@1`, `timers@1` |
| `runtime` | [`worker-pool`](./runtime/worker-pool/README.md) | Built | Apache-2.0 | `review` | `workers@1`, `jobs@1` |
| `runtime` | [`working-state`](./runtime/working-state/README.md) | Built | Apache-2.0 | `review` | `working-state@1` |
| `tasks` | [`admission`](./tasks/admission/README.md) | Built | Apache-2.0 | `draft` | `admission@1` |
| `tasks` | [`goals`](./tasks/goals/README.md) | Built | Apache-2.0 | `draft` | `goals@1` |
| `tasks` | [`intake`](./tasks/intake/README.md) | Built | Apache-2.0 | `review` | `intake@1` |
| `tasks` | [`planner`](./tasks/planner/README.md) | Built | Apache-2.0 | `draft` | `planner@1` |
| `tasks` | [`tasks`](./tasks/tasks/README.md) | Built | Apache-2.0 | `review` | `tasks@1` |
| `knowledge` | [`ingestion`](./knowledge/ingestion/README.md) | Built | Apache-2.0 | `review` | `ingestion@1` |
| `knowledge` | [`memory`](./knowledge/memory/README.md) | Built | Apache-2.0 | `review` | `memory@1` |
| `knowledge` | [`ontology`](./knowledge/ontology/README.md) | Built | Apache-2.0 | `review` | — |
| `knowledge` | [`retrieval`](./knowledge/retrieval/README.md) | Built | Apache-2.0 | `review` | `retrieval@1` |
| `knowledge` | [`search-keyword`](./knowledge/search-keyword/README.md) | Built | Apache-2.0 | `review` | — |
| `knowledge` | [`search-vector`](./knowledge/search-vector/README.md) | Built | Apache-2.0 | `review` | — |
| `knowledge` | [`skills`](./knowledge/skills/README.md) | Built | Apache-2.0 | `review` | `skills@1` |
| `reasoning` | [`constraints`](./reasoning/constraints/README.md) | Built | Apache-2.0 | `review` | `constraints@1` |
| `reasoning` | [`rules`](./reasoning/rules/README.md) | Built | Apache-2.0 | `review` | `rules@1` |
| `safety` | [`action-gate`](./safety/action-gate/README.md) | Built | Apache-2.0 | `execute` | `grants@1` |
| `safety` | [`approvals`](./safety/approvals/README.md) | Built | Apache-2.0 | `commit` | `approvals@1` |
| `safety` | [`budget`](./safety/budget/README.md) | Built | Apache-2.0 | `review` | `budget@1` |
| `safety` | [`completion-gate`](./safety/completion-gate/README.md) | Built | Apache-2.0 | `draft` | — |
| `safety` | [`injection-guard`](./safety/injection-guard/README.md) | Built | Apache-2.0 | `review` | — |
| `safety` | [`reversibility-gate`](./safety/reversibility-gate/README.md) | Built | Apache-2.0 | `execute` | `reversibility@1` |
| `safety` | [`secrets`](./safety/secrets/README.md) | Built | Apache-2.0 | `review` | `secrets@1`, `redactor@1` |
| `safety` | [`tenancy`](./safety/tenancy/README.md) | Built | Apache-2.0 | `review` | `scopes@1`, `dlp@1` |
| `safety` | [`validators`](./safety/validators/README.md) | Built | Apache-2.0 | `draft` | — |
| `tools` | [`mcp-bridge`](./tools/mcp-bridge/README.md) | Built | Apache-2.0 | `draft` | — |
| `tools` | [`tool-gateway`](./tools/tool-gateway/README.md) | Built | Apache-2.0 | `review` | `tools@1` |
| `collaboration` | [`artifacts`](./collaboration/artifacts/README.md) | Built | Apache-2.0 | `draft` | `artifacts@1` |
| `collaboration` | [`blackboard`](./collaboration/blackboard/README.md) | Built | Apache-2.0 | `review` | `blackboard@1` |
| `collaboration` | [`choices`](./collaboration/choices/README.md) | Built | Apache-2.0 | `draft` | `choices@1` |
| `collaboration` | [`delegation`](./collaboration/delegation/README.md) | Built | Apache-2.0 | `review` | `delegation@1` |
| `collaboration` | [`workspace-ui`](./collaboration/workspace-ui/README.md) | Built | Apache-2.0 | `review` | `workspace-ui@1` |
| `assurance` | [`alerts`](./assurance/alerts/README.md) | Built | Apache-2.0 | `review` | — |
| `assurance` | [`audit-ledger`](./assurance/audit-ledger/README.md) | Built | Apache-2.0 | `execute` | `audit@1` |
| `assurance` | [`diagnostics`](./assurance/diagnostics/README.md) | Built | Apache-2.0 | `review` | `diagnostics@1` |
| `assurance` | [`evals`](./assurance/evals/README.md) | Built | Apache-2.0 | `review` | `evals@1` |
| `assurance` | [`harness-refinement`](./assurance/harness-refinement/README.md) | Built | Apache-2.0 | `review` | `harness-refinement@1` |
| `assurance` | [`independent-review`](./assurance/independent-review/README.md) | Built | Apache-2.0 | `draft` | `review@1` |
| `assurance` | [`observability`](./assurance/observability/README.md) | Built | Apache-2.0 | `review` | — |
<!-- END:AUTO:KITS_CATALOG -->

## Kit Names and Port Names

A kit is named for what it does; the port it provides is named for the capability other kits call through it. Most of them match (`memory` provides `memory@1`). Where they differ, the **Provides** column above shows the port, for example `action-gate` → `grants@1`, `operation-journal` → `operations@1`, `worker-pool` → `workers@1`, `tool-gateway` → `tools@1`, and `tenancy` → `scopes@1` + `dlp@1`. Several kits may provide the same port so a workspace can swap one for another: `harness`, `cli-executor` and `procedure-executor` all provide `executor@1`. Kits always depend on the port, never on a kit name.

## Source Layout Inside a Kit

A kit keeps a single `src/index.ts` while it is small. Split it into role modules when `src/index.ts` passes **500 lines**, or **350 lines with three or more roles**. A role is each provided port, its extension handlers as a group, its event listeners as a group, and its registered tools as a group.

| File | Holds |
|---|---|
| `index.ts` | The composition root: exports, the kit definition, and `create()`. `create()` parses config, calls `requirePort` and builds per-instance state in that order, builds the runtime object, then the port, then the adapters. |
| `constants.ts` | Values only: the `<KIT>_KIT` manifest constant (the one place besides `index.ts` that imports `../kit.json`), collection names, limits, regexes, exported codes. No functions, no imports of other `src/` files. |
| `types.ts` | Types only, including `<Kit>Runtime`. It compiles to an empty module and is imported with `import type`. |
| `helpers.ts`, `<topic>.ts` (pure) | Small pure functions: error helpers, document ids, converters, predicates, validation, matching. They never touch `rt`, ports or the store. |
| `store.ts`, `<topic>.ts` (services) | Plain functions with `rt` as the first parameter: document reads and writes, CAS loops, lookups. |
| `port.ts` (or `<name>-port.ts`), `guards.ts`, `intercepts.ts`, `collectors.ts`, `extensions.ts`, `events.ts`, `tools.ts` | The adapters: `create<Name>Port(rt)`, `create<Kit>Guards(rt)`, `register<Kit>Tools(rt, port)` and so on. An adapter that calls the kit's own port receives it as an argument. |

Imports point downward (types and constants, then pure modules, then services, then adapters, then `index.ts`), and no file imports `index.ts`. Two files never import each other: functions that call each other share a file.

**The runtime object (`rt`).** `create()` builds one `<Kit>Runtime` per instance and passes it as `rt`. It holds `handles`, the parsed config, eagerly required ports, and per-instance state. A `Map` or `Set` is a `readonly` field. A value that gets reassigned is a field without `readonly`, always used as `rt.field` and never destructured. Optional ports are still looked up lazily (`rt.handles.getPort(...)` inside a method or handler), never in `create()`. Nothing mutable lives at module scope, and nothing that belongs to a single call (one task run, one request) is stored on `rt`.
