# @nsym/kit-completion-gate

Authority kit for `task.complete` verifying computed evidence observations, trusted JSON evidence field predicates, goal status/criteria, and zero unresolved `operations@1` records before task completion.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `completion-gate` |
| **Package** | `@nsym/kit-completion-gate@0.1.0` |
| **Section** | `tasks` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `draft` |
| **Provides Ports** | — |
| **Requires Ports** | `goals@1` |
| **Optional Ports** | `artifacts@1`, `operations@1` |
| **Authority For** | `task.complete` |

## Extension Points


| Point | Kind | Stage | Phase | Optional |
|---|---|---|---|---|
| `task.complete` | `guard` | `evidence-check` | `authority` | No |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `requireEvidenceArtifacts` | `boolean` | `true` | No | — |

## Workspace Wiring

```yaml
level: draft
kits:
  - "@nsym/kit-completion-gate@0.1.0"
```
