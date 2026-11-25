# @nsym/kit-goals

Finite and continuous goal lifecycle kit (`goals@1`) emitting `goal.revised` to invalidate stale grants/approvals/plans and contributing goal summaries to `context.build`.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `goals` |
| **Package** | `@nsym/kit-goals@0.1.0` |
| **Section** | `tasks` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `draft` |
| **Provides Ports** | `goals@1` |
| **Requires Ports** | — |
| **Optional Ports** | — |

## Extension Points


| Point | Kind | Stage | Phase | Optional |
|---|---|---|---|---|
| `context.build` | `collect` | `goal-summary` | `goal` | Yes |

## Events

- **Publishes:** `goal.revised`
- **Listens:** —

## Owned State & Collections

- **Owns:** `goal`

| Collection | Indexes |
|---|---|
| `goals` | `by_status` (`status`), `by_tenant` (`tenantId`) |

## Configuration (`configSchema`)

No configuration options (`{}`).

## Workspace Wiring

```yaml
level: draft
kits:
  - "@nsym/kit-goals@0.1.0"
```
