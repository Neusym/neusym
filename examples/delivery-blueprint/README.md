# Event-Driven Hybrid Delivery Blueprint (`examples/delivery-blueprint`)

Runnable reference blueprint demonstrating Neusym's **deterministic-gates + parallel-agentic-workers** architecture (Stripe Minions / OpenAI Symphony pattern) composed purely from declarative manifests (`workspace.yaml` for agentic workers, `gate-workspace.yaml` for zero-LLM `procedure-executor` gates sharing one SQLite + blob store, and `webhooks.yaml`).

```mermaid
flowchart LR
    W["HMAC Webhook (intake@1)"] --> P["preflight (procedure-executor, 0 LLM)"]
    P --> WA["worker-a (parallel, frozen contract)"]
    P --> WB["worker-b (parallel, frozen contract)"]
    WA --> IG["integrate-gate (sandbox.integrate_archives, 0 LLM)"]
    WB --> IG
    IG -- "passed === true" --> RV["independent-review + reversibility-gate + commit"]
    IG -- "passed === false (when)" --> CR["conflict-resolver (bounded integrator)"]
    CR --> RV
```

## Zero-LLM Deterministic Gate Breakdown
- **`preflight` (`blueprint.preflight`, 0 LLM tokens):** Computes `baseDigestSha256`, extracts exported symbol signatures via `extractExportedSymbols`, and publishes a frozen interface contract on `blackboard@1`.
- **`worker-a` & `worker-b` (parallel DAG fan-out):** Automatically receive frozen `plan.contract` context items from `planner@1`, edit isolated overlays, and export `RunnerSessionArchive` artifacts.
- **`integrate-gate` (`sandbox.integrate_archives`, 0 LLM tokens):** Consumes array `$fromStep` archive references `[worker-a, worker-b]`, merges via `ast-merge-3way`, detects cross-archive symbol drift, and runs the allowlisted test suite in an isolated session.
- **`conflict-resolver` (`when: { $fromStep: 'integrate-gate', path: 'passed', equals: false }`):** Skipped automatically on clean merges; triggered with bounded conflict/drift context when integration fails.

## Run
```bash
node examples/delivery-blueprint/run-blueprint.mjs --mode scripted
```
