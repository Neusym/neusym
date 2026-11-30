# @neusym/contract-diagnostics

Per-run summaries built from run events, a failure taxonomy grouped by cause, tool, run manifest and model, and feedback on runs.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-diagnostics@0.1.0` |
| **Port** | `diagnostics@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | — |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Owned Events

| Event Type | Publisher | Description |
|---|---|---|
| `feedback.recorded` | Kit provider | Emitted when a person or an automated scorer rates a run (up or down, with labels). |
| `defect.tagged` | Kit provider | Emitted when a structured defect definition is tagged onto a recorded run. Payload: { recordId, defectId, runId, taskId?, severity, ownerLayer?, source }. |
| `defect.recorded` | Kit provider | Emitted when an automated or manual run defect record is synthesized or tagged. Payload: { recordId, defectId, runId, taskId?, severity, ownerLayer?, source, synthesized? }. |
