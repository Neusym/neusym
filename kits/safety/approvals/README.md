# @neusym/kit-approvals

Human-in-the-loop approval kit (`approvals@1`) binding approval requests to exact arguments, goal revision, and live target-state hashes (`readTargetState`), enforcing separation of duties (`allowSelfApprove: false`), multi-signature quorum (`requiredApprovers` distinct approvers, 1-5; `DUPLICATE_APPROVER`; one rejection rejects), approver roles (`allowedApproverRoles`, matched against `approverRolesByActor` and `scopes@1` scopes; `APPROVER_ROLE_FORBIDDEN`), scheduler expiry and SLA escalation timers (`escalationSteps`, which add their roles to any approver-role restriction and notify through `notifier@1`), `signal.resolved` wakeups, and rejection feedback.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `approvals` |
| **Package** | `@neusym/kit-approvals@0.1.0` |
| **Section** | `safety` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `commit` |
| **Provides Ports** | `approvals@1` |
| **Requires Ports** | `grants@1` |
| **Optional Ports** | `diagnostics@1`, `goals@1`, `notifier@1`, `scheduler@1`, `scopes@1`, `redactor@1`, `budget@1`, `review@1`, `artifacts@1` |

## Extension Points

| Point | Kind | Stage | Phase | Optional |
|---|---|---|---|---|
| `action.authorize` | `guard` | `commit-approval` | `approval` | No |

## Events

- **Publishes:** `approval.requested`, `approval.decided`, `approval.expired`, `approval.stale`, `signal.resolved`
- **Listens:** `goal.revised`, `signal.resolved`

## Owned State & Collections

- **Owns:** `approval`

| Collection | Indexes |
|---|---|
| `approvals` | `by_status` (`status`), `by_goal_status` (`goalId`, `status`), `by_task_status` (`taskId`, `status`), `by_params` (`paramsHash`), `by_tenant` (`tenantId`) |
| `approval_rule_counts` | — |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `allowSelfApprove` | `boolean` | `false` | No | — |
| `expireAfterMs` | `integer` | `259200000` | No | How long a request stays open before it expires, when the request names no expiry (0: never). With scheduler@1 bound, an expiry timer wakes the task waiting on it. *(min: 0)* |
| `defaultRequiredApprovers` | `integer` | `1` | No | Default number of distinct approvers required before an approval completes (1-5). *(min: 1, max: 5)* |
| `defaultAllowedApproverRoles` | `string[]` | `[]` | No | Optional default role names required to approve pending requests. |
| `approverRolesByActor` | `object` | `{}` | No | Optional declarative map of actorId -> assigned approver role names. |
| `escalationSteps` | `object[]` | `[]` | No | Optional progressive SLA escalation steps scheduled when a request stays pending. |
| `decisionRules` | `object[]` | `[]` | No | Rules that approve named requests without a person, on the record: when a request opens, the first rule that names its tool (toolNames: exact names or prefix.*), finds every label in goalLabels on the request's goal, and (with requireApprovedReview) finds an approved independent review of exactly this call, approves it as the actor rule:<id>, unless it has made maxPerDay decisions today (UTC, counted in the store so processes share it). A request another check sent to a person (an action that cannot be undone, a rule table that asks for approval) is decided only by a rule that names that check's code in escalations. A rule never rejects, never decides while the kill switch is on, and never decides a request that needs several approvers. Taken from this config only. Each rule: `id`, `toolNames`, optional `goalLabels`, `requireApprovedReview`, `escalations`, `maxPerDay`. |

## Workspace Wiring

```yaml
level: commit
kits:
  - "@neusym/kit-approvals@0.1.0"
```
