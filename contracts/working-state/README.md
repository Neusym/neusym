# `@nsym/contract-working-state`

Contract for `working-state@1`: a structured, monotonic external working-state ledger (`goalSummary`, `known`, `tried`, `next`, `never`, plus operator-pinned `operatorGoalSummary` and `fence`) that persists outside the model's context window and survives crashes, resumes, and context compaction.
