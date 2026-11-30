# @neusym/kit-validators

Deterministic structural and invariant validation guards on `action.authorize`, `task.complete`, and optional `memory.admit`.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `validators` |
| **Package** | `@neusym/kit-validators@0.1.0` |
| **Section** | `reasoning` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `draft` |
| **Provides Ports** | — |
| **Requires Ports** | — |
| **Optional Ports** | — |

## Extension Points

| Point | Kind | Stage | Phase | Optional |
|---|---|---|---|---|
| `action.authorize` | `guard` | `invariant-validators` | `validate` | No |
| `task.complete` | `guard` | `completion-validators` | `validate` | No |
| `memory.admit` | `guard` | `memory-validators` | `validate` | Yes |

## Configuration (`configSchema`)

No configuration options (`{}`).

## Workspace Wiring

```yaml
level: draft
kits:
  - "@neusym/kit-validators@0.1.0"
```
