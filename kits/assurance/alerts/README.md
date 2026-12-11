# @neusym/kit-alerts

Rule-based alert forwarding: events an operator should know about (a spent budget, the kill switch turned on, a failed plan step, a paused plan, a write refused as tainted, an output held back) become `alert` notices on `notifier@1`, each with an urgency (`low`, `normal`, `urgent`), instead of a hook in each kit.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `alerts` |
| **Package** | `@neusym/kit-alerts@0.1.0` |
| **Section** | `assurance` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | — |
| **Requires Ports** | `notifier@1` |
| **Optional Ports** | — |

## Events

- **Publishes:** —
- **Listens:** `*`, `action.completed`, `budget.exceeded`, `kill_switch.changed`, `plan.budget_exhausted`, `plan.step_failed`, `task.changed`
- **Delivery Policy:** `startAt: "latest"`, `onFailure: "dead-letter"`

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `defaultRules` | `boolean` | `true` | No | Forward the built-in stops: a spent budget, the kill switch turned on, a failed plan step, a paused plan, a write refused as tainted, a secret leak blocked, and output held back. |
| `rules` | `object[]` | `[]` | No | More rules, each `{ id, eventTypes, where?, codes?, urgency?, title? }`. Every matching rule sends its own notice. |

## Rules

A rule matches an event when its type is one of `eventTypes` (exact, `prefix.*` or `*`), every `where` field of the payload equals the value given (or one of a list), and, with `codes`, the payload's `code`, `haltCode`, `failureCode` or `reasonCode` is one of them (exact, or `PREFIX_*`). A malformed rule, or two rules with one id, stops the workspace from starting.

| Default rule | Event | Urgency |
|---|---|---|
| `budget-exceeded` | `budget.exceeded` | `urgent` |
| `kill-switch-on` | `kill_switch.changed` with `enabled: true` | `urgent` |
| `plan-step-failed` | `plan.step_failed` | `normal` |
| `plan-paused` | `plan.budget_exhausted` | `normal` |
| `write-blocked` | `action.completed`, `denied` with `TAINTED_WRITE_BLOCKED` | `urgent` |
| `output-blocked` | `task.changed` to `blocked_output` (a leaked secret, or any other output refusal) | `urgent` |

The guards that stop work for security (`injection-guard`, `secrets`) publish no events of their own: their refusals show on the call (`action.completed`) or on the task (`task.changed`), which is where these rules look.

## Notices

- **Kind** `alert`, **ref** the event id, **urgency** from the rule.
- **Title** the rule's `title`, or the event type and its code.
- **Summary** the event type and the payload's ids, codes and fixed words (`taskId`, `goalId`, `planId`, `stepId`, `scopeId`, `toolName`, `status`, the codes, `decidedBy`, `enabled`), each only when it is a short value without spaces. Free text from a payload (a halt reason, a kill-switch reason) is never copied: it can quote what a run read.
- **Id** `alert:<rule id>:<event id>`, so a redelivered event finds the notice already sent and nothing is sent twice.
- Evaluation work (a non-live event, a sandbox trial's `evalRunId`) and work whose capture is `none` send no alerts.

## Workspace Wiring

```yaml
level: review
kits:
  - "@neusym/kit-alerts@0.1.0"
kitConfigs:
  alerts:
    rules:
      - id: halted-for-money
        eventTypes: [task.changed]
        where: { status: halted }
        codes: [BUDGET_*]
        urgency: urgent
```
