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

## Operation keys and evidence

- **Operation key.** A tool that declares `opKeyFields` is called under its business key, `<opKeyPrefix ?? tool name>:<sha256 of those fields>`, the same key the gateway derives (`businessOpKey` in `@neusym/contract-tools`). A plan retry is a new task with a new run, so it finds the first attempt's journal record and gets its result instead of doing the write again. A record of that key made with other arguments fails the task with `OPERATION_PARAMS_MISMATCH`; a `procedureInput` without a key field fails it with `OP_KEY_FIELD_MISSING`. A tool without `opKeyFields` is keyed on the run (`proc:<run id>`). A resumed run keeps the key it was checkpointed with.
- **Evidence.** Each result is saved as a JSON `evidence` artifact under `procedure/<run id>`, trusted only when the tool reported `untrusted: false`, with `metadata.producedByTool` set to the tool's name (`ARTIFACT_METADATA_PRODUCED_BY_TOOL`). The run's observation records the tool's effect and, for a trusted result, its declared `dataContract.evidenceFields`, as the harness records them.
- **Requeues.** A step refused for a moment (`TOKENS_RESERVED` from the step guard, `GUARD_COMMIT_CONFLICT` after a few quick tries, or `RUNNER_UNAVAILABLE` below) goes back to the queue without its tool having run, and starts afresh. The requeues in a row are counted on the run, since the task's own `requeues` is cleared when its run resumes; past 10 the task halts with `REQUEUE_LIMIT_EXCEEDED`.
- **Runner unavailable.** A tool that reports `RUNNER_UNAVAILABLE` (its runner could not start the command: the Docker daemon is down) recorded nothing, since nothing ran. The step's task goes back to the queue with `notBefore` 30 seconds later, doubling up to 10 minutes per requeue, and runs again instead of failing as if its command had (a verify step's plan retry would rerun the build it judges). Past 10 requeues the task halts with `REQUEUE_LIMIT_EXCEEDED`. A tool with a journaled effect (`execute`, `commit`) is not requeued this way. `RUNNER_IMAGE_UNAVAILABLE` (the image is not there) fails the task: waiting does not fix it.

## Workspace Wiring

```yaml
level: review
kits:
  - "@neusym/kit-procedure-executor@0.1.0"
```
