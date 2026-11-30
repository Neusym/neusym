# @neusym/contract-evals

Eval cases captured from recorded runs, replayed in shadow mode against recorded tool results, scored against expectations with pass^k, and compared with each case's recorded baseline.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-evals@0.1.0` |
| **Port** | `evals@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | — |
| **Contract Suite** | Yes (`build*ContractCases`) |
| **Host-Only Members** | `configureSuite`, `createTrialCase`, `rotateHeldOutSuite` |

## Owned Events

| Event Type | Publisher | Description |
|---|---|---|
| `eval.completed` | Kit provider | Emitted when an eval suite run finishes, with its pass rates and the cases it fixed or regressed. |
