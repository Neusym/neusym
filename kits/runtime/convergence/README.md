# `@nsym/kit-convergence`

Provides `convergence@1`, tracking stage-aware attempt fingerprints (`computeSawHash`), injecting structured `EXPECTED / SAW / FENCE / DEAD ENDS` context into `context.build`, and enforcing identical-`SAW` stagnation exit on `harness.step` (and optionally via `planner@1`).
