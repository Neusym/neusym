# @neusym/kit-resilience

Transient retry with exponential backoff (reads, plus writes whose tool declares `idempotentByOpKey` and carries an `opKey`), per-tool circuit-breaker (`retry-and-breaker` on `action.execute`, refusing with `CIRCUIT_OPEN` while open), and cross-process run-lease fencing (`run-lease` on `harness.step` denying with `HALT_LEASE_LOST`, code `LEASE_LOST`).

Only a transient error is retried and counted against the breaker. An answer the target gave (`retryable: false`, as `mcp-bridge` marks a server's own error verdict), a definitive rejection (code `OPERATION_REJECTED` or `outcome: 'rejected'`, such as a declined payment) and this side's own fencing refusals are neither: the target is reachable, so its breaker is left as it was.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `resilience` |
| **Package** | `@neusym/kit-resilience@0.1.0` |
| **Section** | `runtime` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | — |
| **Requires Ports** | `tasks@1`, `queue@1` |
| **Optional Ports** | `identity@1`, `redactor@1` |
| **Required Capabilities** | `store@1`: `fencing` |

## Extension Points

| Point | Kind | Stage | Phase | Optional |
|---|---|---|---|---|
| `action.execute` | `intercept` | `retry-and-breaker` | `resilience` | No |
| `harness.step` | `guard` | `run-lease` | `compat` | Yes |

## Events

- **Publishes:** `resilience.breaker_opened`, `resilience.breaker_closed`
- **Listens:** —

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
  - "@neusym/kit-resilience@0.1.0"
```
