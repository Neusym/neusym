# @neusym/contract-working-state

Contract for `working-state@1`: a structured, monotonic external working-state ledger (`goalSummary`, `known`, `tried`, `next`, `never`, plus operator-pinned `operatorGoalSummary` and `fence`) that persists outside the model's context window and survives crashes, resumes, and context compaction.

## Contract Overview

| Field | Value |
|---|---|
| **Package** | `@neusym/contract-working-state@0.1.0` |
| **Port** | `working-state@1` |
| **Kind** | `kit` |
| **Edition** | Open Source (`Apache-2.0`) |
| **Composition Rules** | — |
| **Capabilities** | `monotonic-ledger` |
| **Contract Suite** | Yes (`build*ContractCases`) |
