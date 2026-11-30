# @neusym/kit-operation-journal

Write-ahead idempotent execution journal (`operations@1`) tracking `PREPARED → CONFIRMED / REJECTED / UNKNOWN` external writes, preventing duplicate mutations on retries/timeouts, locking restore mode, re-probing `UNKNOWN` outcomes with `sweepUnknown` (for tools with `supportsProbe`, via `tools@1` `probeOperation`, with exponential backoff up to `maxProbeAttempts`), and routing the rest to human reconciliation. A write left `PREPARED` for `preparedStaleMs` (its process stopped mid-call, or its outcome could not be saved) is marked `UNKNOWN` by the next `sweepUnknown`, then probed, or escalated through `notifier@1` when its tool cannot be probed; a call that was only slow saves its own outcome over that mark when it returns. A write without an `opKey` gets one from its tool, arguments and the work it belongs to: the task and run, or, outside any task or run, its trace (one request), so a repeat within that work replays the first outcome while a separate request making the same write runs it again.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `operation-journal` |
| **Package** | `@neusym/kit-operation-journal@0.1.0` |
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
| `preparedStaleMs` | `integer` | `900000` | No | How long a write may stay PREPARED before sweepUnknown takes it for lost (its process stopped, or its outcome could not be saved) and marks it UNKNOWN, to be probed or reconciled. *(min: 1000)* |

## Workspace Wiring

```yaml
level: execute
kits:
  - "@neusym/kit-operation-journal@0.1.0"
```
