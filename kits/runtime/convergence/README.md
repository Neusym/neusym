# @neusym/kit-convergence

Provides `convergence@1`, tracking stage-aware attempt fingerprints (`computeSawHash`), injecting structured `EXPECTED / SAW / FENCE / DEAD ENDS` context into `context.build`, and enforcing identical-`SAW` stagnation exit on `harness.step` (and optionally via `planner@1`).

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `convergence` |
| **Package** | `@neusym/kit-convergence@0.1.0` |
| **Section** | `runtime` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | `convergence@1` |
| **Requires Ports** | `tasks@1` |
| **Optional Ports** | `artifacts@1`, `redactor@1`, `notifier@1`, `working-state@1` |

## Extension Points

| Point | Kind | Stage | Phase | Optional |
|---|---|---|---|---|
| `harness.step` | `guard` | `stagnation-check` | `plan` | Yes |
| `context.build` | `collect` | `convergence-feedback` | `plan` | Yes |

## Events

- **Publishes:** `convergence.stalled`
- **Listens:** `task.changed`, `action.completed`

## Owned State & Collections

- **Owns:** `convergence_ledger`

| Collection | Indexes |
|---|---|
| `convergence_ledgers` | `by_scope` (`scopeId`), `by_status` (`status`), `by_tenant` (`tenantId`) |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `maxSameSawRepeats` | `integer` | `2` | No | Number of identical SAW fingerprints in a scope that triggers stagnation halt. *(min: 2, max: 20)* |
| `maxDeadEnds` | `integer` | `12` | No | Maximum dead-end attempts retained per scope ledger. *(min: 1, max: 50)* |
| `maxSawChars` | `integer` | `1000` | No | Maximum characters retained per redacted SAW summary. *(min: 64, max: 4000)* |
| `autoTrackTaskFailures` | `boolean` | `false` | No | When true, terminal task failures automatically record a provisional convergence attempt for the task's goal (else its scope, else the task); a richer record of the same task, such as the planner's per-step one, replaces it. |
| `autoTrackToolFailures` | `boolean` | `false` | No | When true, failed action.completed events automatically record a convergence attempt. |

## Workspace Wiring

```yaml
level: review
kits:
  - "@neusym/kit-convergence@0.1.0"
```
