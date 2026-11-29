# @nsym/kit-rules

Versioned declarative rule-table kit (`rules@1`) evaluating deny-precedence admission, action authorization, and completion rules with runtime version management and rollback.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `rules` |
| **Package** | `@nsym/kit-rules@0.1.0` |
| **Section** | `reasoning` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | `rules@1` |
| **Requires Ports** | — |
| **Optional Ports** | `approvals@1`, `tasks@1` |
| **Capabilities** | `versioned-rules` |

## Extension Points

| Point | Kind | Stage | Phase | Optional |
|---|---|---|---|---|
| `trigger.admit` | `guard` | `admission-rules` | `policy` | Yes |
| `action.authorize` | `guard` | `action-rules` | `policy` | No |
| `task.complete` | `guard` | `completion-rules` | `policy` | No |

## Events

- **Publishes:** `rules.changed`
- **Listens:** —

## Owned State & Collections

- **Owns:** `rule_table`

| Collection | Indexes |
|---|---|
| `rule_tables` | `by_domain` (`domain`), `by_tenant` (`tenantId`), `by_name` (`name`), `by_kind` (`kind`) |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `tables` | `object[]` | `[]` | No | — |

### Live trial pinning

When `tasks@1` is bound and a live task carries `evalTrial.target` of kind `rule_table` (set by `evals.startTrialRun`), that exact version is used for the same logical name for that task only, in any workspace sharing the store; active pointers never change. A missing version fails closed with `TRIAL_TARGET_NOT_FOUND` (not retried). Shadow replays keep using their per-trace overrides.

## Workspace Wiring

```yaml
level: review
kits:
  - "@nsym/kit-rules@0.1.0"
```
