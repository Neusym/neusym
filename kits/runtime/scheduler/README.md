# @neusym/kit-scheduler

Durable one-shot and repeating timer kit (`scheduler@1`, host-only `timers@1`; rule `Z10` requires a `budget@1` provider in any workspace that binds it) driving approval expiries, continuous monitoring plans, and opt-in `scheduler.wait` agent pauses via `queue@1` and `signal.resolved`.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `scheduler` |
| **Package** | `@neusym/kit-scheduler@0.1.0` |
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
| `maxAttempts` | `integer` | `5` | No | Failed attempts to fire a timer before its job dies; a scheduled timer whose job died gets a new one on a later fireDue, after a wait that doubles with each death in a row (up to 12 in a row, then it stays scheduled). *(min: 1)* |
| `retryAfterMs` | `integer` | `1000` | No | Wait before a timer whose firing failed is tried again. *(min: 0)* |
| `waitTool` | `boolean` | `false` | No | Registers the scheduler.wait tool (with tools@1 loaded): an agent pauses its own run for a number of seconds, and the run goes on when the timer fires. |
| `maxWaitSeconds` | `integer` | `604800` | No | The longest pause scheduler.wait accepts. *(min: 1)* |

## Repeating Schedules

A timer with `intervalMs` is a repeating schedule: each firing commits its `signal.resolved` and `schedule.tick` together with the record's next `dueAtMs` and `tickCount`, and the same queue job is given back (not counted as an attempt) until the next tick is due, so a schedule is never left without a job between ticks. A job that comes back before its timer is due (its lease ran out before it was answered) is held until then (outcome `skipped`), so no timer ever fires early. After `maxTicks` firings the timer turns `fired` and its job is done.

## Timers That Follow a Timer

Work that waits a while after each round (a plan's checks, a probe that backs off) sets the next timer itself, from the firing of the last one, instead of repeating at a fixed rate. Each firing sits one hop deeper in its event chain than the place its timer was set in, so such rounds would reach the kernel's event depth limit after a few, and the next timer would never fire. A timer scheduled with `continues: <the last timer's id>` keeps that timer's place, as all the ticks of a repeating schedule keep one. The scheduling context's own place counts when it is shallower, or when there is no such timer.

## Timers Left Without a Job

A timer's job is queued before its record is stored, so a refused enqueue stores no timer and a failed commit (or a crash between the two) leaves only a job that finds no timer: such a job is tried again (outcome `retry`, in case its record is still on the way), and once it dies it is let go. A scheduled timer whose job died (it used up `maxAttempts`, or its firer kept dying with it) gets a new job on a later `fireDue`: each call looks into at most 100 dead timer jobs, newest death first, once per process. The wait before the new job is leased starts at twice `retryAfterMs` (at least a second) and doubles with each death since the timer last fired, up to an hour; after 12 deaths in a row the timer is left scheduled, and scheduling its id again gives it a job.

## Workspace Wiring

```yaml
level: review
kits:
  - "@neusym/kit-scheduler@0.1.0"
grants:
  contextIssuer: ["scheduler"]
```
