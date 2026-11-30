# @neusym/kit-budget

Spend, token, step, and action governor (`budget@1`) with tenant kill switch, per-run and per-attempt reservations (`external-proxy` delegated billing), unpriced-model protection (`BUDGET_COST_UNPRICED`), a rolling spend-velocity circuit breaker (`maxSpendPerWindowUsd` over `velocityWindowMs`, default 60 s; `BUDGET_VELOCITY_EXCEEDED`), and read-only enforcement in `shadow`/`simulation` modes.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `budget` |
| **Package** | `@neusym/kit-budget@0.1.0` |
| **Section** | `permissions` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | `budget@1` |
| **Requires Ports** | — |
| **Optional Ports** | `tasks@1` |
| **Authority For** | `delegation.spawn` |

## Extension Points

| Point | Kind | Stage | Phase | Optional |
|---|---|---|---|---|
| `harness.step` | `guard` | `step-budget` | `budget` | Yes |
| `action.authorize` | `guard` | `action-budget` | `budget` | No |
| `delegation.spawn` | `guard` | `delegation-budget` | `budget` | Yes |

## Events

- **Publishes:** `budget.exceeded`, `budget.threshold_reached`, `kill_switch.changed`
- **Listens:** `model.called`, `task.changed`

## Owned State & Collections

- **Owns:** `budget_ledger`

| Collection | Indexes |
|---|---|
| `budget_ledgers` | `by_scope` (`scopeId`) |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `killSwitchDefault` | `boolean` | `false` | No | — |
| `tokenReservationTtlSeconds` | `integer` | `900` | No | How long the tokens and cost a step reserved for its model call stay reserved when the call never settles (a crashed process), before other runs may use them. *(min: 1)* |
| `attemptReservationTtlSeconds` | `integer` | `900` | No | Maximum lifetime of an active per-attempt reservation before it transitions to uncertain (retaining its hold until reconciled). *(min: 1)* |
| `maxTokensPerCall` | `integer` | `0` | No | Maximum output tokens one step's model call may produce on a budgeted scope (0 means uncapped: the call may write whatever maxTokens and maxCostUsd leave once its estimated input is reserved). This is a hard per-call output ceiling, with or without maxTokens: a reply that reaches it ends with finishReason length and fails the task with MODEL_OUTPUT_TRUNCATED. *(min: 0)* |
| `trackUnbudgetedScopes` | `boolean` | `true` | No | When true (default), usage observations for scopes without an explicit budget or defaultLimits automatically materialize a metering-only ledger (limits: {}) so total tokens and cost are tracked without imposing caps. |
| `warningThresholdRatio` | `number` | `0.8` | No | Fractional budget usage ratio (0..1) that emits budget.threshold_reached once per scope and limit kind before exhaustion (0 disables). *(min: 0, max: 1)* |
| `defaultLimits` | `object` | — | No | Limits for a scope nobody set a budget for: its first live step or action creates its ledger with these. Without it, a scope with no ledger is not limited (Z10 then only proves a budget provider is bound). |

## Workspace Wiring

```yaml
level: review
kits:
  - "@neusym/kit-budget@0.1.0"
```
