# @neusym/contract-rules

Versioned declarative policy rule tables with tenant-scoped storage, active pointers, and shadow-mode evaluation overrides.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-rules@0.1.0` |
| **Port** | `rules@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | `versioned-rules` |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Owned Events

| Event Type | Publisher | Description |
|---|---|---|
| `rules.changed` | Kit provider | Emitted when a versioned rule table is registered or activated. Payload: { tableId, name, domain, version, action }. |
