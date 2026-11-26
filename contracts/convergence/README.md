# `@nsym/contract-convergence`

Contract for `convergence@1`: tracks attempt progression (`stageReached`, `failureSignatures`, `notRunCount`, `haltCode`), computes deterministic `computeSawHash` fingerprints, injects structured `EXPECTED / SAW / FENCE / DEAD ENDS` feedback, and halts stalled scopes on identical-`SAW` repeats.
