# @nsym/kit-scheduler

Durable one-shot and repeating timer kit (`scheduler@1`, host-only `timers@1`; rule `Z10` requires a `budget@1` provider in any workspace that binds it) driving approval expiries, continuous monitoring plans, and opt-in `scheduler.wait` agent pauses via `queue@1` and `signal.resolved`.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `scheduler` |
| **Package** | `@nsym/kit-scheduler@0.1.0` |
| **Section** | `runtime` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | `scheduler@1`, `timers@1` |
| **Requires Ports** | `queue@1` |
| **Optional Ports** | `tools@1` |
| **Special Grants Requested** | `contextIssuer` |

## Events

- **Publishes:** `signal.resolved`, `schedule.tick`
- **Listens:** —

## Owned State & Collections

- **Owns:** `timer`

| Collection | Indexes |
|---|---|
| `timers` | `by_tenant` (`tenantId`), `by_status` (`status`), `by_task` (`taskId`) |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `fireBatchSize` | `integer` | `100` | No | Due timers one fireDue call takes at most, when the host names no limit. *(min: 1)* |
| `leaseMs` | `integer` | `30000` | No | How long a fireDue call holds a due timer before another call may take it over. *(min: 1)* |
| `maxAttempts` | `integer` | `5` | No | Failed attempts to fire a timer before its job is given up (the timer then stays scheduled). *(min: 1)* |
| `retryAfterMs` | `integer` | `1000` | No | Wait before a timer whose firing failed is tried again. *(min: 0)* |
| `waitTool` | `boolean` | `false` | No | Registers the scheduler.wait tool (with tools@1 loaded): an agent pauses its own run for a number of seconds, and the run goes on when the timer fires. |
| `maxWaitSeconds` | `integer` | `604800` | No | The longest pause scheduler.wait accepts. *(min: 1)* |

## Repeating Schedules

A timer with `intervalMs` is a repeating schedule: each firing commits its `signal.resolved` and `schedule.tick` together with the record's next `dueAtMs` and `tickCount`, and the same queue job is given back (not counted as an attempt) until the next tick is due, so a schedule is never left without a job between ticks. A job that comes back before its timer is due (its lease ran out before it was answered) is held until then (outcome `skipped`), so no timer ever fires early. After `maxTicks` firings the timer turns `fired` and its job is done.

## Workspace Wiring

```yaml
level: review
kits:
  - "@nsym/kit-scheduler@0.1.0"
grants:
  contextIssuer: ["scheduler"]
```
