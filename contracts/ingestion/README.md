# @neusym/contract-ingestion

Content-addressed source document ingestion, deterministic chunking, and source.changed notifications.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-ingestion@0.1.0` |
| **Port** | `ingestion@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | — |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Owned Events

| Event Type | Publisher | Description |
|---|---|---|
| `source.changed` | Kit provider | Emitted when an ingested source document is added, updated, or deleted. |
