# `@neusym/kit-harness-refinement`

Governed harness refinement kit (`harness-refinement@1`, Apache-2.0 OSS):

- **Uniform 6-layer inspection:** Lists and inspects `prompt_note`, `agent_def`, `skill`, `memory`, `constraint_set`, `rule_table`, and `model_route` through one port (`listComponents`, `getComponent`).
- **Session-local overlays (`prompt_note`):** TTL-bounded, versioned per `(sessionId, key)`, tagged `tainted: true` with `meta.overlayPolicy = "tainted-only"` so clean runs and clean delegated helpers never get tainted.
- **Two-phase async refinement jobs (`jobs@1`):** Enforces store fence tokens (`FENCE_STALE`), fails closed on missing budget ledgers (`BUDGET_SCOPE_NOT_FOUND`), filters out held-out suite runs via `evals@1`, detaches refinement `model.called` events from live runs, and routes Tier 2 global promotions through `proposals@1` when bound.
- **Rollback by ID & `Z15` isolation:** Session rollbacks deactivate notes and advance target fences; host-only `rollbackGlobal` and `purgeSessionOverlays` are stripped from all kit facades; `Z15` forbids any guard, intercept, or filter kit from depending on `harness-refinement@1`.
