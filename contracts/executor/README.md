# @neusym/contract-executor

The loop that runs or resumes one task run (model proposals, tool calls, checkpoints, completion).

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-executor@0.1.0` |
| **Port** | `executor@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | — |
| **Contract Suite** | Yes (`build*ContractCases`) |
| **Host-Only Members** | `subscribeStream` |

## Owned Extension Points

| Point | Phases | Requires Authority | Description |
|---|---|---|---|
| `context.build` | `collect`: `goal` → `plan` → `skills` → `knowledge`; `filter`: `redact` → `isolate` → `taint` | No | Collects and filters context items before model input. |
| `harness.step` | `guard`: `budget` → `compat` → `plan` | No | Guards checked before each model step in the execution loop. |

## Owned Events

| Event Type | Publisher | Description |
|---|---|---|
| `model.called` | Kit provider | Emitted after each model proposal call, successful or failed, with token, cost, latency, finish reason and run manifest. |
| `model.limit_reached` | Kit provider | Emitted once when a model provider refuses an executor's run for a usage or rate limit: which adapter, when the limit resets (when the provider said), the code, and the run that met it. Runs for that adapter wait until then instead of failing. |
| `agent.tool_called` | Kit provider | Emitted for each tool call an executor observed inside an external agent it ran (a CLI agent's own Read, Edit or Bash), which did not go through tools@1: tool name, outcome and duration, for diagnostics. Untrusted: the agent reported it. |
