# @nsym/kit-constraints

Provides `constraints@1`: versioned, scope-matched deterministic constraint sets (`never`, `always`, `required_check`, `split_rule`) capped at 240 single-line characters per rule, with `context.build` injection and shadow/trial isolation.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `constraints` |
| **Package** | `@nsym/kit-constraints@0.1.0` |
| **Section** | `knowledge` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | `constraints@1` |
| **Requires Ports** | — |
| **Optional Ports** | `tasks@1` |

## Extension Points

| Point | Kind | Stage | Phase | Optional |
|---|---|---|---|---|
| `context.build` | `collect` | `active-constraints` | `skills` | Yes |

## Events

- **Publishes:** `constraints.changed`
- **Listens:** —

## Owned State & Collections

- **Owns:** `constraint_set`

| Collection | Indexes |
|---|---|
| `constraint_sets` | `by_name` (`name`), `by_kind` (`kind`) |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `staticSets` | `array` | `[]` | No | Optional static constraint sets merged below tenant-activated versions of the same name. |

## Workspace Wiring

```yaml
level: review
kits:
  - "@nsym/kit-constraints@0.1.0"
```
