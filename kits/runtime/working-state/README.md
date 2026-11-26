# `@nsym/kit-working-state`

Provides `working-state@1`, storing an external working-state ledger per scope (`known`, `tried`, `next`, `never`, plus operator-pinned `operatorGoalSummary` and `fence`). Injects fresh state into `context.build` at `phase: "plan"` with taint separation between the operator frame and model-written ledger entries.
