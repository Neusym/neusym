# @neusym/contract-artifacts

Immutable versioned draft and evidence artifacts backed by content-addressed blobs.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-artifacts@0.1.0` |
| **Port** | `artifacts@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | — |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Owned Events

| Event Type | Publisher | Description |
|---|---|---|
| `artifact.created` | Kit provider | Emitted when a new non-deduplicated artifact version is saved. Payload: { artifactId, key, version, kind, sha256, sizeBytes, taskId?, runId?, goalId?, trusted? }. |
