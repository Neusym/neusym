# @neusym/contract-scheduler

Durable one-shot timers and recurring schedules: timers fire as signal.resolved and recurring schedules emit schedule.tick (Z10: a workspace that binds it binds budget@1).

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-scheduler@0.1.0` |
| **Port** | `scheduler@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | `Z10` |
| **Capabilities** | — |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Owned Events

| Event Type | Publisher | Description |
|---|---|---|
| `schedule.tick` | Kit provider | Emitted when a recurring schedule ticks. Payload: { scheduleId, scheduleKey, tickCount, dueAtMs, purpose? }. |
