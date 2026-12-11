# `@neusym/contract-harness-refinement`

Port contract for `harness-refinement@1`: uniform inspection across harness layers (`prompt_note`, `agent_def`, `skill`, `memory`, `constraint_set`, `rule_table`, `model_route`), session-local tainted-only prompt notes, asynchronous background refinement jobs, evidence-linked refinement ledger, rollback by ID, and the **`Z15`** guard isolation rule.

- **Port:** `harness-refinement@1` (`kind: "kit"`)
- **Host-only members:** `rollbackGlobal`, `purgeSessionOverlays`
- **Events:** `harness.refined`, `harness.reverted`
- **Composition Rule (`Z15`):** No kit contributing a `guard`, `intercept`, or `filter` stage may provide `harness-refinement@1` or depend on it directly or transitively.
