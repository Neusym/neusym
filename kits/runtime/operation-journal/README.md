# @nsym/kit-operation-journal

Write-ahead idempotent execution journal (`operations@1`) tracking `PREPARED → CONFIRMED / REJECTED / UNKNOWN` external writes, preventing duplicate mutations on retries/timeouts, locking restore mode, re-probing `UNKNOWN` outcomes with `sweepUnknown` (for tools with `supportsProbe`, via `tools@1` `probeOperation`, with exponential backoff up to `maxProbeAttempts`), and routing the rest to human reconciliation.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `operation-journal` |
| **Package** | `@nsym/kit-operation-journal@0.1.0` |
| **Section** | `runtime` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `execute` |
| **Provides Ports** | `operations@1` |
| **Requires Ports** | — |
| **Optional Ports** | `secrets@1`, `tools@1`, `notifier@1`, `scheduler@1` |

## Extension Points

| Point | Kind | Stage | Phase | Optional |
|---|---|---|---|---|
| `action.authorize` | `guard` | `restore-and-param-guard` | `precheck` | No |
| `action.execute` | `intercept` | `journal-intent` | `journal` | No |
| `task.complete` | `guard` | `no-open-operations` | `precheck` | No |

## Events

- **Publishes:** `operation.changed`, `signal.resolved`
- **Listens:** —

## Owned State & Collections

- **Owns:** `operation`

| Collection | Indexes |
|---|---|
| `operations` | `by_op_key` (`opKey`), `by_status` (`status`), `by_task` (`taskId`), `by_tenant` (`tenantId`) |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `probeBaseDelayMs` | `integer` | `1000` | No | *(min: 1)* |
| `probeMaxDelayMs` | `integer` | `60000` | No | *(min: 1)* |
| `maxProbeAttempts` | `integer` | `5` | No | *(min: 1)* |

## Workspace Wiring

```yaml
level: execute
kits:
  - "@nsym/kit-operation-journal@0.1.0"
```
