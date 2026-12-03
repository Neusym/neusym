# @neusym/kit-procedure-executor

Model-free deterministic executor kit (`executor@1`) running one guarded tool per task through `tools@1` with `operation-journal` resume recovery, approval parking, and JSON evidence artifacts (marked trusted only when the tool reports `untrusted: false`).

The tool's arguments are the task's `procedureInput`, so the call is tainted when whoever wrote it was: a task carrying an input-taint marker (`input_taint` from a plan step that copied a tainted step's output, or `delegation_taint` from a tainted parent) runs its tool with `tainted: true`, and the `action.authorize` taint guard refuses a write. Other tainted context items (a retry's failure details) reach no model here and leave the call clean.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `procedure-executor` |
| **Package** | `@neusym/kit-procedure-executor@0.1.0` |
| **Section** | `runtime` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | `executor@1` |
| **Requires Ports** | `tasks@1`, `tools@1` |
| **Optional Ports** | `operations@1`, `artifacts@1`, `redactor@1` |

## Extension Points

- **Runs:** `harness.step`

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `tools` | `object` | `{}` | No | Maps a task workerRole to the registered tool name this executor invokes for that role. |
| `defaultTool` | `string` | — | No | Registered tool name invoked for tasks that carry no workerRole. *(minLength: 1)* |

## Workspace Wiring

```yaml
level: review
kits:
  - "@neusym/kit-procedure-executor@0.1.0"
```
