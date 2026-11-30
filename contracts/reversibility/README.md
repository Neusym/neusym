# @neusym/contract-reversibility

Contract for `reversibility@1`: deterministic 3-tier undo-price classification (`one_click | cleanup | no_undo`) with monotonic label escalation (model labels can escalate risk, never downgrade it) and tiered evidence, trace, independent-review, and approval gates, plus an optional digital-twin pre-simulation check that refuses actions whose `twinOperations` fail the `digital-twin@1` simulation (`UNDO_TIER_TWIN_VIOLATION`).

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-reversibility@0.1.0` |
| **Port** | `reversibility@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | `undo-tier-classification` |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Owned Events

| Event Type | Publisher | Description |
|---|---|---|
| `reversibility.evaluated` | Kit provider | Emitted when an authorized action passes undo-tier evaluation. Payload carries toolName, effect, tiers, and matched rule ids only. |
