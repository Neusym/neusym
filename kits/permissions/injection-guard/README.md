# @neusym/kit-injection-guard

Prompt-injection and untrusted-data boundary kit tagging untrusted tool/trigger context, blocking writes on tainted runs (`TAINTED_WRITE_BLOCKED`), and respecting explicit schema-validated declassification.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `injection-guard` |
| **Package** | `@neusym/kit-injection-guard@0.1.0` |
| **Section** | `permissions` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | — |
| **Requires Ports** | — |
| **Optional Ports** | `tasks@1`, `tools@1` |

## Extension Points

| Point | Kind | Stage | Phase | Optional |
|---|---|---|---|---|
| `context.build` | `filter` | `taint-external-text` | `taint` | Yes |
| `action.authorize` | `guard` | `taint-write-guard` | `taint` | No |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `blockTaintedWrites` | `boolean` | `true` | No | — |
| `allowDeclassifiedOutputs` | `boolean` | `true` | No | Whether tool-gateway-validated declassified read-tool outputs may remain untainted for downstream governed writes. |
| `taintedDraftAllowlist` | `string[]` | `[]` | No | Exact draft-effect tool names allowed to execute while a run is tainted (e.g. sandbox.exec, working_state.update). Never applies to execute or commit tools. |

## Workspace Wiring

```yaml
level: review
kits:
  - "@neusym/kit-injection-guard@0.1.0"
```
