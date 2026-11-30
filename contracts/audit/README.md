# @neusym/contract-audit

Append-only hash-chained decision and action audit ledger.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-audit@0.1.0` |
| **Port** | `audit@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | — |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Owned Events

| Event Type | Publisher | Description |
|---|---|---|
| `audit.witness_failed` | Kit provider | Emitted when an automatic witness (witnessEveryNEntries) could not be published: the chain does not verify (code AUDIT_CHAIN_INVALID) or blobs@1 or notifier@1 failed. Payload carries the seq due a witness, a code and a short reason. |
