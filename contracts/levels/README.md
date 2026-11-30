# @neusym/contract-levels

The platform's level policy (Rule 8): the ports, authorities and extension-point phases each authority level requires, cumulative from review to commit. Never names a kit.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-levels@0.1.0` |
| **Kind** | `levels` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | `Z5`, `Z6`, `Z7`, `Z8` |
| **Capabilities** | — |
| **Contract Suite** | No |

## Authority Levels (`Z5–Z8`)

| Level | Required Ports (Incremental) | Required Authorities | Required Phases |
|---|---|---|---|
| `review` | `store@1`, `bus@1`, `tasks@1`, `tools@1`, `scopes@1`, `budget@1`, `secrets@1` | — | `action.authorize[guard]:budget`, `action.authorize[guard]:taint`, `action.authorize[guard]:tenant`, `context.build[filter]:redact` *(when run)*, `context.build[filter]:isolate` *(when run)*, `context.build[filter]:taint` *(when run)*, `output.release[guard]:secret-leak` *(when run)*, `output.release[guard]:tenant-dlp` *(when run)*, `harness.step[guard]:budget` *(when run)*, `trigger.admit[guard]:identity` *(when run)* |
| `draft` | `goals@1`, `artifacts@1` | `task.complete` | `task.complete[guard]:authority`, `task.complete[guard]:validate`, `action.authorize[guard]:validate` |
| `execute` | `grants@1`, `operations@1`, `audit@1` | `action.authorize` | `action.authorize[guard]:precheck`, `action.authorize[guard]:authority`, `action.execute[intercept]:journal`, `task.complete[guard]:precheck` |
| `commit` | `approvals@1`, `notifier@1` | — | — |
