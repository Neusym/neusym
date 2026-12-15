# @neusym/contract-admission

Contract for `admission@1`: a queue of work with capacity. Work is submitted once per group under a key, by a source, with what to start (a goal and its plan, or one task); it waits for room in the queue and its group, for its source's daily starts, or for an operator's release (a held source), and starts by priority, then age. Refusals are closed codes. Releasing and cancelling are host members. A submission's title and description are untrusted text, passed to the started work as untrusted context only. The `admission.submit` tool is taken only from a call no model chose, from clean context.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-admission@0.1.0` |
| **Port** | `admission@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | — |
| **Contract Suite** | No |

## Owned Events

| Event Type | Publisher | Description |
|---|---|---|
| `admission.waiting` | Kit provider | Emitted when submitted work is recorded and waits for room (or for a release, when its source is held). Payload carries ids and names only: { admissionId, group, source, priority, held }. |
| `admission.started` | Kit provider | Emitted when waiting work starts. Payload: { admissionId, group, source, goalId?, planId?, taskId? }. |
| `admission.refused` | Kit provider | Emitted when a submission is refused. Payload: { admissionId, group, source, code }; never its title or description. |
| `admission.finished` | Kit provider | Emitted when started work ends and gives its place back, or waiting work is cancelled. Payload: { admissionId, group, source, outcome }. |
