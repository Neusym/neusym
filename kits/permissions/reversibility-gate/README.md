# @nsym/kit-reversibility-gate

Provides `reversibility@1`, deterministically classifying actions into `one_click`, `cleanup`, or `no_undo` tiers and enforcing the corresponding authority and evidence ladder (trusted evidence, trace verification, independent review, and wakeable human approval) with monotonic label escalation. When `digital-twin@1` is bound and a call's args carry `twinOperations`, the transition is simulated first and an invalid one is denied (`UNDO_TIER_TWIN_VIOLATION`).

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `reversibility-gate` |
| **Package** | `@nsym/kit-reversibility-gate@0.1.0` |
| **Section** | `permissions` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `execute` |
| **Provides Ports** | `reversibility@1` |
| **Requires Ports** | `tools@1`, `tasks@1` |
| **Optional Ports** | `artifacts@1`, `review@1`, `approvals@1`, `digital-twin@1` |

## Extension Points

| Point | Kind | Stage | Phase | Optional |
|---|---|---|---|---|
| `action.authorize` | `guard` | `undo-tier-gate` | `policy` | No |
| `task.complete` | `guard` | `undo-tier-gate` | `policy` | Yes |

## Events

- **Publishes:** `reversibility.evaluated`
- **Listens:** —

## Owned State & Collections

- **Owns:** `reversibility_policy`

| Collection | Indexes |
|---|---|
| `reversibility_policies` | `by_name` (`name`), `by_active` (`active`), `by_tenant` (`tenantId`) |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `staticPolicies` | `array` | `[]` | No | Optional static reversibility policies merged below tenant-managed policies of the same name. |
| `enforceOnTaskComplete` | `boolean` | `false` | No | When true, task.complete verifies trusted evidence requirements for active reversibility policies. |

## Workspace Wiring

```yaml
level: execute
kits:
  - "@nsym/kit-reversibility-gate@0.1.0"
```
