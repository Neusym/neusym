# @neusym/contract-proposals

Proposed improvements to agent definitions: turns people's corrections of rated-down runs into a new, inactive definition version, evaluates it as a release candidate on a held-out suite, and keeps the verdict and the instructions diff for the person deciding. Never promotes.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-proposals@0.1.0` |
| **Port** | `proposals@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | — |
| **Contract Suite** | Yes (`build*ContractCases`) |

## Owned Events

| Event Type | Publisher | Description |
|---|---|---|
| `proposal.changed` | Kit provider | Emitted when a proposal is requested, drafted, evaluated, adopted, rejected, superseded or fails. Carries ids, state, counts and flags, never instructions or correction text. |
