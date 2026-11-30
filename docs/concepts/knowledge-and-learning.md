# Knowledge, Memory & Falsifiable Self-Learning

> **In Plain English:** Agents get smarter when they search company documents and learn from past mistakes — but naive "auto-learning" is dangerous because a single hallucination can corrupt future decisions. Neusym separates search, lineage, and candidate memory (which can *never* relax security guards), and requires every prompt/rule upgrade to pass locked, unseen test suites before going live.

An autonomous environment that cannot retain institutional facts repeats past mistakes; an autonomous environment that lets unverified memory or self-graded prompt edits alter production policies silently drifts into failure. Neusym resolves this tension through **four governed state planes** and a **falsifiable, locked-gate self-learning loop**.

---

## 1. The Four Institutional State Planes

Neusym separates live ground truth, semantic lineage, learned episodic memory, and scope-safe retrieval across `kits/knowledge/`:

| State Plane | Kits | Edition | Governance & Freshness Guarantee |
|---|---|---|---|
| **1. Authoritative Operational State** | `tool-gateway`, `mcp-bridge`, `operation-journal`, `artifacts` *(optional: `digital-twin`)* | OSS *(twin: EE)* | `dataContract.maxAgeMs` freshness validation, `readTargetState` snapshot hashing before `commit`, write-ahead `PREPARED → CONFIRMED / UNKNOWN` reconciliation. |
| **2. Semantic World Model & Lineage** | `ontology`, `ingestion` (OSS) · `knowledge-graph`, `lineage` (EE) | OSS + EE | `source.changed` drives `lineage` cycle-safe transitive `derived.invalidated`, purging stale derived summaries and caches automatically (`v5-01`). |
| **3. Institutional & Episodic Memory** | `memory` (OSS) · `memory-consolidation` (EE) | OSS + EE | `fact`, `episode`, and `preference` claims enter strictly as **candidates** via `memory.admit` with anti-echo protection and **`Z14` guard isolation**. |
| **4. Scope-Safe Hybrid Retrieval** | `retrieval`, `search-keyword`, `search-vector` (OSS) · `search-graph` (EE) | OSS + EE | Reciprocal Rank Fusion (`rrf`) across FTS, embeddings (`embedding@1`), and graph queries under strict **`Z11–Z12` permission intersection** and instant cache invalidation on `scope.revoked` (`v5-02`, `v5-18`). |

---

## 2. Knowledge Confidentiality & Guard Isolation (`Z11–Z14`)

Four composition rules enforced at both `neusym plan` and kernel boot prevent memory poisoning and authorization leakage:

```mermaid
flowchart LR
    SRC["Source Docs & Entities<br/>(ingestion · knowledge-graph)"] -->|"source.changed"| LIN["lineage (EE)<br/>Transitive invalidation"]
    SRC --> IDX["search-index@1 + embedding@1<br/>search-keyword · search-vector · search-graph"]
    IDX -->|"Z11-Z12 Permission Intersection"| RET["retrieval@1<br/>Invalidates cache on scope.revoked"]
    FB["feedback.recorded"] -->|"Candidate episode only"| MEM["memory@1 + memory-consolidation (EE)<br/>Anti-echo + 2-stage retrieval/slot gate"]
    RET -->|"context.build (read-only)"| CTX["Model Context"]
    MEM -->|"context.build ONLY (Z14)"| CTX
    MEM -.->|"FORBIDDEN BY Z14"| GRD["Authorization Guards<br/>action-gate · policy-engine · budget · injection-guard"]
```

- **`Z11` & `Z12` (Fail-Closed Scope Filtering & Intersection):** Every retrieval query filters strictly by the caller's active `scopes@1`. Any merged multi-source summary requires the **intersection** of every constituent source's permissions (`v5-18`), and revoking an actor's scope (`scope.revoked`) invalidates cached results immediately (`v5-02`).
- **`Z13` & `Z14` (Candidate Memory Never Influences Guards):** Learned `fact`, `episode`, and `preference` claims enter strictly as `candidate` records (`v5-11`). Composition rule `Z14` (enforced on `@neusym/contract-memory` and `@neusym/contract-policy`) **forbids any guard-contributing kit from depending on `memory@1` or enabling `allowCandidateClaims`**. Memory can shape prompts and plans via `context.build` (behind two-stage `retrieval_gate` + `slot_gate` and anti-echo checks) — never relax an authorization guard.

---

## 3. Closed-Loop Falsifiable Self-Learning

In Neusym, operator corrections and tagged defects are treated as **candidate hypotheses**, never automatic live mutations. Every improvement must pass locked, unseen evaluation gates before promotion:

```mermaid
flowchart LR
    RUN["1. Live Execution<br/>tasks · harness · cli-executor<br/>(pinned run_manifests)"] -->|"spans + events"| DIAG["2. Diagnose & Tag (OSS)<br/>diagnostics@1<br/>failure categories · defect registry · feedback"]
    DIAG -->|"feedback.recorded / defects"| EVAL["3. Locked Evals (OSS)<br/>evals@1<br/>heldOut + locked replay & live sandbox trials<br/>pass^k · Tier 1/2 scorers · cost ratio"]
    DIAG -->|"redacted corrections & defects"| PROP["4. Multi-Target Proposals (EE)<br/>proposals@1<br/>agent_def · skill · rule_table<br/>model_route · constraint_set"]
    PROP -->|"candidate release"| RM["5. Gated Release Manager (EE)<br/>release-manager@1<br/>evaluating -> candidate | blocked<br/>promote · rollback · revoke"]
    EVAL -->|"eval.completed"| RM
    RM -.->|"in-flight runs keep pinned manifest"| RUN
```

### Stage-by-Stage Breakdown

#### Step 1 — Trace & Diagnose (`@neusym/kit-diagnostics`, `@neusym/kit-observability`, OSS)
- Every run produces a single span tree (`intake.admit` → `task.run` → `agent.step` → `model.call` / `tool.call` → guards) and kernel-stamped events (`guard.refused`, `action.completed`, `model.called`).
- `diagnostics` classifies run outcomes (`loop`, `model_error`, `output_blocked`, `budget`, etc.), supports a structured **defect taxonomy** (`neusym defects define` / `tag` / `list`), and aggregates reports grouped by `category`, `haltCode`, `tool`, `refusal`, `manifest`, `model`, `defect`, or `capability_gap`.

#### Step 2 — Locked Held-Out Evals & Live Sandbox Trials (`@neusym/kit-evals`, OSS)
Neusym supports two complementary suite kinds:
1. **Shadow Replay Suites (`kind: "replay"`):** Capture recorded live runs (`neusym eval capture`) and replay them deterministically against recorded tool outputs in `shadow` mode (zero external side effects). Scores runs with Tier 1 deterministic checks (`grounded_numbers`, `errors_handled`, status/halt codes, cost/token ratios) and Tier 2 answer scorers (`exact`, `token-overlap`, `rule`, `model-judge` with per-case cooldown and USD caps), reporting `pass rate`, `pass^k`, `fixed`, `regressed`, and `costRegressed` (`v5-12`, `v5-35`).
2. **Metered Live Sandbox Trial Suites (`kind: "trial"`):** Execute real candidate tasks in an isolated `draft` evaluation workspace (`workerRole: "eval"`) under a mandatory per-run cost cap (`eval:<evalRunId>`, `maxCostUsd` required), checking trusted JSON evidence artifacts and optional paired baseline comparison (`pairWith`). See [sandbox-evaluation.md](../design/sandbox-evaluation.md).

> **Anti-Goodhart Rule:** `heldOut: true` and `locked: true` on eval suites are **one-way** and host-only (`hostMembers`). Once a suite is marked `heldOut` or `locked`, neither agents nor API clients can flip it back or mutate its cases (`EVAL_SUITE_HELD_OUT_IMMUTABLE`, `EVAL_SUITE_LOCKED`). Held-out suites are immune to automatic feedback capture and strictly isolated from proposal drafting inputs.

#### Step 3 — Multi-Target Versioned Proposals (`@neusym/kit-proposals`, Enterprise)
Turns rated-down runs and structured defects into candidate versioned updates across **five versioned targets**:
- `agent_def` (`harness` / `cli-executor` instructions, model, `toolAllowlist`, `maxSteps`)
- `skill` (`skills@1`)
- `rule_table` (`rules@1`)
- `model_route` (`model-router@1`)
- `constraint_set` (`constraints@1`)

Supports `--auto-route` (layer-routed defect-to-target selection) and opt-in verified-defect learning on tainted runs (forwarding only redacted structured defect metadata — never raw untrusted tool output).

#### Step 4 — Gated Rollouts & Instant Rollback (`@neusym/kit-release-manager`, Enterprise)
- Evaluates candidate releases against held-out replay or asynchronous live trial suites (`evaluating` → `candidate` | `blocked`, `RELEASE_GATE_BLOCKED`, `v5-27`).
- Checks compatibility (`release-compat`), blocks unrecorded shadow side effects (`shadow-gate`), and surfaces or blocks same-success cost regressions (`blockOnCostRegression`).
- **In-flight manifest pinning (`v5-09`):** Runs already in flight finish on their starting `run_manifest` (`rm_<hash>`); only new tasks pick up the promoted version. Any regression rolls back instantly via `neusym releases rollback` or `POST /releases/rollback`.

---

## 4. End-to-End CLI Walkthrough

```bash
# 1. Inspect failures grouped by defect or guard refusal
neusym report ./ws --by defect
neusym report ./ws --by refusal

# 2. Define a defect taxonomy entry and tag a problematic run
neusym defects define ./ws missing-freshness --severity high --owner-layer constraint_set \
  --description "Answer omitted freshness verification"
neusym defects tag ./ws <runId> missing-freshness --note "Returned cached status without re-check"

# 3. Configure and lock an operator-authored held-out trial suite
neusym eval configure ./ws held-gate --kind trial --held-out --lock \
  --description "Immutable operator release gate"

# 4. Run a metered paired live trial comparing candidate vs baseline
neusym eval trial-start ./ws held-gate \
  --max-cost 2.50 --repeats 3 \
  --target-kind constraint_set --target-id core@v2 \
  --pair-with-target-kind constraint_set --pair-with-target-id core@v1

# 5. (Enterprise) Draft a multi-target proposal, evaluate against held-gate, and promote or rollback
neusym proposals draft ./ws ops-assistant --target-kind constraint_set --target-name core --as ops-1
neusym releases evaluate ./ws <releaseId> --suite held-gate --repeats 3
neusym releases promote ./ws <releaseId> --as ops-1
# Instant rollback if needed:
neusym releases rollback ./ws --name core --as ops-1 --reason "Latency regression observed"
```
