# Event-Driven Hybrid Delivery Blueprint (`examples/delivery-blueprint`)

> **Edition Note:** This end-to-end blueprint combines Apache-2.0 Open Source kits (`intake`, `planner`, `procedure-executor`, `blackboard`, `sandbox`, `independent-review`, `reversibility-gate`) and the `cli-harness-acp` engine with the Commercial Enterprise Edition `@neusym/kit-saga` compensating transaction kit, and is therefore distributed in the full Enterprise monorepo (excluded from standalone Apache-2.0 OSS exports). For 100% Apache-2.0 examples, see `examples/demo-product` and `examples/coding-benchmark`.

Runnable reference blueprint demonstrating Neusym's **deterministic-gates + parallel-agentic-workers** architecture (Stripe Minions / OpenAI Symphony pattern) composed from declarative manifests (`workspace.yaml` for agentic workers + `saga@1`, `gate-workspace.yaml` for zero-LLM `procedure-executor` gates sharing one SQLite + blob store, and `webhooks.yaml`).

```mermaid
flowchart LR
    W["HMAC Webhook (intake@1 / @neusym/server)"] --> P["preflight (procedure-executor, 0 LLM)"]
    P --> WA["worker-a (parallel, frozen contract)"]
    P --> WB["worker-b (parallel, frozen contract)"]
    WA --> IG["integrate-gate (sandbox.integrate_archives, 0 LLM)"]
    WB --> IG
    IG -- "passed === true" --> RV["independent-review + reversibility-gate + saga commit"]
    IG -- "passed === false (when)" --> CR["conflict-resolver (bounded integrator)"]
    CR --> RG["re-verify-gate (sandbox.verify_archive, 0 LLM)"]
    RG --> RV
    RV -- "downstream failure" --> SG["saga@1 reverse-order compensation"]
```

## Covered Flows
1. **HMAC-Signed Webhook Intake (`webhooks.yaml` + `@neusym/server` + `intake@1`):** Verifies signed `POST /webhooks/issue-tracker` admission into `tasks@1` with `tainted: true` external payload, rejects tampered signatures (`401`) and replays (`409`).
2. **Clean Parallel Delivery & Zero-LLM Gates:** `preflight` (0 LLM) freezes domain symbol contracts on `blackboard@1`; `worker-a` and `worker-b` run concurrently with injected `plan.contract` context; `integrate-gate` (0 LLM) merges hot files (`config/billing.json`, `src/services/checkout.js`) via `ast-merge-3way`.
3. **Semantic Drift Recovery + `re-verify-gate`:** Cross-file drift triggers conditional `conflict-resolver` (`when`), followed by a declarative **0-LLM `re-verify-gate`** (`sandbox.verify_archive`), `independent-review`, and green commit.
4. **Durable Saga Rollback (`kit-saga`):** External side effects (`deploy.create_preview`, `ticket.update_status`) registered in `saga@1` are automatically compensated in strict reverse order (`ticket.revert_status` -> `deploy.destroy_preview`) on workflow failure.
5. **Optional ACP Adapter Mode (`--adapter acp`):** Runs `@neusym/engine-cli-harness-acp` via `runner.spawnInSession` (`interactive-sessions`) against the mock ACP v2/v1 agent (`engines/cli-harness/acp/test/mock-acp-agent.mjs`).

## Run
```bash
# Default deterministic scripted CI run (all 4 flows)
node examples/delivery-blueprint/run-blueprint.mjs --mode scripted

# Include ACP interactive-session run
node examples/delivery-blueprint/run-blueprint.mjs --mode scripted --adapter acp

# Live LLM mode (OpenAI-compatible / API)
MODEL_API_KEY=... node examples/delivery-blueprint/run-blueprint.mjs --mode live --base-url https://api.openai.com/v1 --model gpt-4o-mini
```
