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
| **Optional Ports** | `approvals@1` |

## Extension Points


| Point | Kind | Stage | Phase | Optional |
|---|---|---|---|---|
| `trigger.admit` | `guard` | `admission-rules` | `policy` | Yes |
| `action.authorize` | `guard` | `action-rules` | `policy` | No |
| `task.complete` | `guard` | `completion-rules` | `policy` | No |

## Owned State & Collections

- **Owns:** `rule_table`

| Collection | Indexes |
|---|---|
| `rule_tables` | `by_domain` (`domain`), `by_tenant` (`tenantId`), `by_name` (`name`), `by_kind` (`kind`) |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `tables` | `object[]` | `[]` | No | — |

## Workspace Wiring

```yaml
level: review
kits:
  - "@nsym/kit-rules@0.1.0"
```
