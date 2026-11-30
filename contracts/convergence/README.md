# @neusym/contract-convergence

Contract for `convergence@1`: tracks attempt progression (`stageReached`, `failureSignatures`, `notRunCount`, `haltCode`), computes deterministic `computeSawHash` fingerprints, injects structured `EXPECTED / SAW / FENCE / DEAD ENDS` feedback, and halts stalled scopes on identical-`SAW` repeats.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-convergence@0.1.0` |
| **Port** | `convergence@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | `stagnation-detection` |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Owned Events

| Event Type | Publisher | Description |
|---|---|---|
| `convergence.stalled` | Kit provider | Emitted when a scope repeats an identical SAW fingerprint at or above maxSameSawRepeats. Payload carries ids, hashes, and counts only. |
