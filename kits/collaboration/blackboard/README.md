# @nsym/kit-blackboard

Concurrent normalized path-prefix lease coordinator (`blackboard@1`) preventing overlapping worker edits with CAS lock tables, TTL expiry, automatic terminal-task lease cleanup, and `blackboard.*` tools.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `blackboard` |
| **Package** | `@nsym/kit-blackboard@0.1.0` |
| **Section** | `collaboration` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | `blackboard@1` |
| **Requires Ports** | `tasks@1` |
| **Optional Ports** | `tools@1` |

## Events

- **Publishes:** `blackboard.changed`
- **Listens:** `task.changed`

## Owned State & Collections

- **Owns:** `blackboard_lock`, `blackboard_lease`

| Collection | Indexes |
|---|---|
| `blackboard_locks` | — |
| `blackboard_leases` | `by_task` (`holderTaskId`), `by_scope` (`resourceScope`), `by_tenant` (`tenantId`) |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `maxLeaseTtlMs` | `integer` | `1800000` | No | *(min: 1000)* |
| `defaultLeaseTtlMs` | `integer` | `300000` | No | *(min: 1000)* |

## Workspace Wiring

```yaml
level: review
kits:
  - "@nsym/kit-blackboard@0.1.0"
```
