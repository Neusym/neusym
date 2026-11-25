# @nsym/kit-resilience

Transient retry, circuit-breaker (`retry-and-breaker` on `action.execute`), and cross-process run-lease fencing (`run-lease` on `harness.step` throwing `HALT_LEASE_LOST`).

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `resilience` |
| **Package** | `@nsym/kit-resilience@0.1.0` |
| **Section** | `runtime` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | — |
| **Requires Ports** | `tasks@1`, `queue@1` |
| **Optional Ports** | `identity@1`, `secrets@1` |
| **Required Capabilities** | `store@1`: `fencing` |

## Extension Points


| Point | Kind | Stage | Phase | Optional |
|---|---|---|---|---|
| `action.execute` | `intercept` | `retry-and-breaker` | `resilience` | No |
| `harness.step` | `guard` | `run-lease` | `compat` | Yes |

## Owned State & Collections

- **Owns:** `quarantine_record`

| Collection | Indexes |
|---|---|
| `quarantine_records` | `by_tool` (`toolName`) |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `maxRetries` | `integer` | `3` | No | *(min: 0)* |
| `baseBackoffMs` | `integer` | `250` | No | *(min: 0)* |
| `failureThreshold` | `integer` | `3` | No | *(min: 1)* |
| `quarantineMs` | `integer` | `30000` | No | *(min: 0)* |
| `taskQueue` | `string` | `"tasks"` | No | *(minLength: 1)* |

## Workspace Wiring

```yaml
level: review
kits:
  - "@nsym/kit-resilience@0.1.0"
```
