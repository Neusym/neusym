# @neusym/kit-blackboard

Concurrent normalized path-prefix lease coordinator (`blackboard@1`) preventing overlapping worker edits with `exclusive` / `shared-read` / `symbol-write` lease modes, CAS lock tables, TTL expiry, automatic terminal-task lease cleanup, and `blackboard.*` tools. A conflicting acquire records a wait-for edge; when it closes a wait-for cycle and the requesting run is the cycle's youngest member, it returns `DEADLOCK_YIELD` instead of `RESOURCE_LOCK_CONFLICT` so that run can yield its held leases instead of waiting for TTL expiry (the `blackboard.acquire` tool hands the agent the cycle's run ids and tells it to release its leases and acquire again). The cycle search follows wait edges one waiting run at a time and reads ages (a run's oldest live lease, via `by_run`) only for the runs it meets, so however many other leases and stale edges a tenant holds, they never hide a cycle; a run's wait edges are dropped when it acquires, releases, or its task ends, and expired edges the search meets are deleted. Runs can also publish frozen interface contracts (write leases on their bound paths fail with `CONTRACT_FROZEN`) and shared notes. A freeze is refused with `RESOURCE_LOCK_CONFLICT` while another run holds a live write lease on its bound paths (the publisher's own leases do not count), and freezes and acquires on a scope commit through its lock doc one at a time, so no other run's write lease taken before or racing with a freeze outlives it; the `blackboard-live-sync` `context.build` collector feeds active frozen contracts and other runs' notes on the caller's leased scopes back as `blackboard.live_sync` context items. It sees only leases the run already holds when its context is built: `cli-executor` builds the prompt after taking `procedureInput.lease`, and a `harness` run that leases a scope mid-run (`blackboard.acquire`) gets that scope's items on its next step through the `blackboard-live-sync-delta` `context.delta` collector, when `harness.enableContextDelta` is on (items it has seen are not sent again; a contract revision or an updated note arrives as a new item).

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `blackboard` |
| **Package** | `@neusym/kit-blackboard@0.1.0` |
| **Section** | `collaboration` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | `blackboard@1` |
| **Requires Ports** | `tasks@1` |
| **Optional Ports** | `tools@1`, `redactor@1` |

## Extension Points

| Point | Kind | Stage | Phase | Optional |
|---|---|---|---|---|
| `context.build` | `collect` | `blackboard-live-sync` | `plan` | Yes |
| `context.delta` | `collect` | `blackboard-live-sync-delta` | `notes` | Yes |

## Events

- **Publishes:** `blackboard.changed`, `blackboard.contract_changed`
- **Listens:** `task.changed`

## Owned State & Collections

- **Owns:** `blackboard_lock`, `blackboard_lease`, `blackboard_contract`, `blackboard_note`, `blackboard_wait_edge`

| Collection | Indexes |
|---|---|
| `blackboard_locks` | — |
| `blackboard_wait_edges` | `by_waiter` (`waiterRunId`), `by_tenant` (`tenantId`) |
| `blackboard_leases` | `by_task` (`holderTaskId`), `by_scope` (`resourceScope`), `by_run` (`holderRunId`), `by_tenant` (`tenantId`) |
| `blackboard_contracts` | `by_scope` (`resourceScope`), `by_key` (`contractKey`), `by_tenant` (`tenantId`) |
| `blackboard_notes` | `by_scope` (`resourceScope`), `by_kind` (`kind`), `by_tenant` (`tenantId`) |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `maxLeaseTtlMs` | `integer` | `1800000` | No | *(min: 1000)* |
| `defaultLeaseTtlMs` | `integer` | `300000` | No | *(min: 1000)* |
| `maxCasRetries` | `integer` | `32` | No | *(min: 1)* |
| `contractToolAuthor` | `"agent"` \| `"system"` | `"agent"` | No | Who a contract published through blackboard.contract_publish is recorded as. "system" makes it a system contract no agent can revise or invalidate, and applies only to calls whose caller says no model chose them (ToolInvokeEnv.modelFree: a procedure-executor step); a model's call (a harness agent, a CLI run tool, a bridge) records an agent contract even then. A contract published from tainted context is stored as tainted either way and never reaches an agent as trusted. |

### Contract authors and trust

A contract's `authorKind` decides who may change it: an agent (a call made inside a run) can neither revise nor invalidate a `system` contract, while an `agent` contract can be revised by any run that passes `allowRevision: true`. Port callers set `authorKind` themselves (default: `agent` inside a run, else `system`); the `blackboard.contract_publish` tool records `contractToolAuthor` for a call made by a procedure step (`ToolInvokeEnv.modelFree`, which `procedure-executor` sets) and `agent` for any other call, so a model that reaches the tool (a harness agent, a CLI agent's run tools, a bridge) never makes a system contract. A version published from tainted context (`PublishContractInput.tainted`, which the tool takes from `ToolInvokeEnv.tainted`) is stored with `tainted: true`. The live-sync collectors hand a contract to agents as trusted only when the system froze it from clean context: such an item carries the `policy` source, one of the sources the context filters (`injection-guard`) trust. Every other contract, and every note, is untrusted reference data.

## Workspace Wiring

```yaml
level: review
kits:
  - "@neusym/kit-blackboard@0.1.0"
```
