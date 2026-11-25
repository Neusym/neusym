# @nsym/kit-approvals

Human-in-the-loop approval kit (`approvals@1`) binding approval requests to exact arguments, goal revision, and live target-state hashes (`readTargetState`), enforcing separation of duties (`allowSelfApprove: false`), scheduler expiry timers, `signal.resolved` wakeups, and rejection feedback.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `approvals` |
| **Package** | `@nsym/kit-approvals@0.1.0` |
| **Section** | `permissions` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `commit` |
| **Provides Ports** | `approvals@1` |
| **Requires Ports** | `grants@1` |
| **Optional Ports** | `diagnostics@1`, `goals@1`, `notifier@1`, `scheduler@1`, `secrets@1` |

## Extension Points


| Point | Kind | Stage | Phase | Optional |
|---|---|---|---|---|
| `action.authorize` | `guard` | `commit-approval` | `policy` | No |

## Events

- **Publishes:** `signal.resolved`
- **Listens:** `goal.revised`, `signal.resolved`

## Owned State & Collections

- **Owns:** `approval`

| Collection | Indexes |
|---|---|
| `approvals` | `by_status` (`status`), `by_goal_rev` (`goalId`, `goalRevision`), `by_params` (`paramsHash`), `by_tenant` (`tenantId`) |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `allowSelfApprove` | `boolean` | `false` | No | — |
| `expireAfterMs` | `integer` | `259200000` | No | How long a request stays open before it expires, when the request names no expiry (0: never). With scheduler@1 bound, an expiry timer wakes the task waiting on it. *(min: 0)* |

## Workspace Wiring

```yaml
level: commit
kits:
  - "@nsym/kit-approvals@0.1.0"
```
