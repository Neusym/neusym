# @neusym/contract-grants

Versioned, revocable action grants and standing-seal policy evaluation.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-grants@0.1.0` |
| **Port** | `grants@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | — |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Owned Events

| Event Type | Publisher | Description |
|---|---|---|
| `grant.issued` | Kit provider | Emitted when an execution grant is issued. Payload: { grantId, policyVersion, version, goalId?, goalRevision?, tools, effects }. |
| `grant.revoked` | Kit provider | Emitted when an execution grant is revoked. Payload: { grantId, policyVersion, version, reason?, goalId? }. |
| `standing_seal.changed` | Kit provider | Emitted when a standing seal is issued, replaced or revoked. Payload: { sealId, action, workKind, policyVersion, tools, effects }. |
