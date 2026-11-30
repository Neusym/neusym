# Open-Core Editions: Open Source (`Apache-2.0`) vs. Enterprise Edition

Neusym uses a **strictly enforced, buyer-based Open-Core model** across all **177** workspace packages: **145 Apache-2.0 Open Source packages**, **30 Commercial Enterprise Edition packages**, and **2 private test/example packages**.

---

## 1. Guiding Architecture Principle

```mermaid
flowchart TB
    subgraph OSS["Open Source Core — Apache-2.0 (145 Packages)"]
        C1["Thin Core (5): sdk · kernel · loader · operator · testkit"]
        C2["ALL 65 Open Contracts (@neusym/contract-*)<br/>Ports · Extension Points · Events · Rules Z1-Z14"]
        C3["Operator Apps (3): @neusym/cli · @neusym/server (131 Routes) · @neusym/console"]
        C4["Local & Test Profiles (@neusym/profiles) + 26 Engines<br/>sqlite · memory · fs · local-fts · docker · openai-compat<br/>ai-sdk · mcp-transport (stdio/http) · cli-harness-acp"]
        C5["44 Core, Safety, Reliability & Knowledge Kits<br/>All 5 Authority Levels (empty -> commit) · taint declassification<br/>working-state · convergence · constraints · reversibility-gate<br/>independent-review · blackboard · planner · delegation · evals"]
    end

    subgraph EE["Enterprise Edition — Commercial License (30 Packages)"]
        E1["HA Self-Host Profile (@neusym-ee/profiles) + 11 Engines<br/>Postgres (store/bus/queue/index) · S3 · OpenBao · OIDC<br/>OTel GenAI · Webhook Notifier · Firecracker microVM · A2A HTTP"]
        E2["Automated Closed-Loop Self-Learning (3 Built Kits)<br/>proposals · release-manager · memory-consolidation"]
        E3["Enterprise Governance, Multi-System & Graph (10 Built Kits)<br/>policy-engine · supply-chain · model-router · simulation<br/>saga · a2a-bridge · event-router<br/>knowledge-graph · search-graph · lineage"]
        E4["Reasoning, Twin, Registry & Browser (5 Built Kits)<br/>digital-twin · model-registry · reasoner · solver · browser-agent"]
    end

    EE -->|"Plugs strictly into open Apache-2.0 contracts<br/>Zero OSS -> EE dependencies (CI-enforced)"| C2
```

### Why This Split Works for Both Developers and Enterprises
1. **100% Open Contract Layer:** Every single port, extension point, event, JSON Schema, and rule (`Z1–Z14`) is `Apache-2.0`. Neither vendor lock-in nor hidden internal hooks exist: Enterprise packages plug into the exact same `@neusym/contract-*` interfaces available to community kits and engines.
2. **Complete Single-Node Governed Runtime in OSS:** Individual developers, researchers, and teams can run all **5 authority levels (`empty` → `commit`)**, write-ahead `operation-journal`, bound `approvals`, `reversibility-gate`, `independent-review`, structured taint declassification, `working-state`, `convergence`, `constraints`, `blackboard` leases, `ast-merge-3way`, schema-pinned MCP (`stdio`/`http`), ACP interactive sessions (`cli-harness-acp`), vector + FTS retrieval, locked held-out replay/trial `evals`, `@neusym/cli`, `@neusym/server`, `examples/demo-product`, and the full `examples/coding-benchmark` completely under **Apache-2.0**.
3. **Enterprise Edition (`LICENSE-EE`) Focuses on Organizational Scale & Automation:** Multi-process HA VPC infrastructure (`postgres`, `s3`, `openbao`, `oidc`, `otel-genai`, `webhook`, `firecracker`), cross-system compensating `saga` rollbacks, federated HTTPS `a2a-bridge`, hybrid LLM `event-router`, automated multi-target `proposals` + `release-manager` rollouts, enterprise `policy-engine` + `supply-chain` vetting, multi-provider `model-router`, `knowledge-graph` + `lineage` + `memory-consolidation`, and counterfactual `simulation`.

---

## 2. Complete Edition Breakdown (`177` Workspace Packages)

| Layer | Total | Open Source (`Apache-2.0`) | Enterprise Edition (Commercial) | Private |
|---|---:|---:|---:|---:|
| **Core (`core/*`)** | **5** | **5** (`sdk`, `kernel`, `loader`, `operator`, `testkit`) | 0 | 0 |
| **Contracts (`contracts/*`)** | **65** | **65** (all 15 engine ports, 47 kit ports, `levels`, `points`, `events`) | 0 | 0 |
| **Apps (`apps/*`)** | **3** | **3** (`@neusym/cli`, `@neusym/server`, `@neusym/console`) | 0 | 0 |
| **Profiles (`profiles*`)** | **2** | **1** (`@neusym/profiles`: `test`, `local`) | **1** (`@neusym-ee/profiles`: `self-host`) | 0 |
| **Engines (`engines/*/*`)** | **37** | **26** (all built) | **11** (all built) | 0 |
| **Kits (`kits/*/*`)** | **62** | **44** (`43` built + `1` shelved `outbox`) | **18** (all built) | 0 |
| **Examples & Scenarios** | **3** | **1** (`@neusym/example-connector-demo`) | 0 | **2** (`scenarios`, `status-report`) |
| **Total** | **177** | **145** | **30** | **2** |

---

## 3. Exact Package Classification Matrix

### A. Enterprise Edition Packages (`30` Commercial Packages)

| Category | Package Path | Package Name | Status | Purpose |
|---|---|---|---|---|
| **Profile** | `profiles-ee` | `@neusym-ee/profiles` | Built | Production multi-process `self-host` profile wiring |
| **Engines (11)** | `engines/store/postgres` | `@neusym/engine-store-postgres` | Built | Multi-process PostgreSQL document, CAS, fence & event store |
| | `engines/bus/postgres` | `@neusym/engine-bus-postgres` | Built | Multi-process event bus (`LISTEN/NOTIFY`, tenant leases) |
| | `engines/queue/postgres` | `@neusym/engine-queue-postgres` | Built | Durable multi-worker queue (`FOR UPDATE SKIP LOCKED`) |
| | `engines/index/postgres` | `@neusym/engine-index-postgres` | Built | PostgreSQL `tsvector` scope-filtered search index |
| | `engines/blobs/s3` | `@neusym/engine-blobs-s3` | Built | S3 / MinIO / R2 content-addressed tenant blob storage |
| | `engines/vault/openbao` | `@neusym/engine-vault-openbao` | Built | OpenBao / Vault dynamic secret leases & revocation |
| | `engines/identity/oidc` | `@neusym/engine-identity-oidc` | Built | Enterprise OIDC / JWKS SSO & role mapping |
| | `engines/telemetry/otel-genai` | `@neusym/engine-telemetry-otel-genai` | Built | OpenTelemetry GenAI OTLP trace & cost exporter |
| | `engines/notifier/webhook` | `@neusym/engine-notifier-webhook` | Built | HMAC-signed outbound webhook operator notifications |
| | `engines/runner/firecracker` | `@neusym/engine-runner-firecracker` | Built | Hardened offline Firecracker microVM runner (jailer, seccomp L2, warm CoW pool) |
| | `engines/a2a-transport/http` | `@neusym/engine-a2a-transport-http` | Built | Production HTTPS A2A v1.0 transport with peer allowlist, card pinning & vault auth |
| **Self-Learning Kits (3)** | `kits/assurance/proposals` | `@neusym/kit-proposals` | Built | Automated multi-target proposal drafting (`agent_def`, `skill`, `rule_table`, `model_route`, `constraint_set`) |
| | `kits/assurance/release-manager` | `@neusym/kit-release-manager` | Built | Held-out replay & async trial-gated release promotion, compatibility & instant rollback |
| | `kits/knowledge/memory-consolidation` | `@neusym/kit-memory-consolidation` | Built | Automated episode capture & multi-episode memory distillation (`Z14`) |
| **Governance & Multi-System Kits (10)** | `kits/permissions/policy-engine` | `@neusym/kit-policy-engine` | Built | Organization-wide declarative policy rules (`Z13–Z14`) |
| | `kits/permissions/supply-chain` | `@neusym/kit-supply-chain` | Built | Package & connector install vetting (`package.install`) |
| | `kits/runtime/saga` | `@neusym/kit-saga` | Built | Durable reverse-order compensating transaction coordinator |
| | `kits/collaboration/a2a-bridge` | `@neusym/kit-a2a-bridge` | Built | Governed A2A v1.0 inbound (tainted) & outbound (pinned) peer federation |
| | `kits/tasks/event-router` | `@neusym/kit-event-router` | Built | Hybrid symbolic + taint-isolated LLM semantic event router |
| | `kits/model/model-router` | `@neusym/kit-model-router` | Built | Versioned multi-model routing, tier escalation & cooldown fallbacks |
| | `kits/knowledge/knowledge-graph` | `@neusym/kit-knowledge-graph` | Built | Cross-system entity/relation graph & permission-intersected summaries |
| | `kits/knowledge/search-graph` | `@neusym/kit-search-graph` | Built | Graph traversal search contributor to `retrieval@1` |
| | `kits/knowledge/lineage` | `@neusym/kit-lineage` | Built | Cycle-safe transitive invalidation (`derived.invalidated`) |
| | `kits/tools/simulation` | `@neusym/kit-simulation` | Built | Counterfactual dry-run candidate evaluation & deterministic ranking |
| **Reasoning, Twin, Registry & Browser Kits (5)** | `kits/knowledge/digital-twin` | `@neusym/kit-digital-twin` | Built | Live mirrored system digital twin with staleness measurement, invariant checks & blast-radius simulation |
| | `kits/model/model-registry` | `@neusym/kit-model-registry` | Built | Tenant-scoped model catalog with pricing, capabilities, provenance & lifecycle status |
| | `kits/reasoning/reasoner` | `@neusym/kit-reasoner` | Built | Deterministic stratified Datalog rule chaining & proof traces |
| | `kits/reasoning/solver` | `@neusym/kit-solver` | Built | Deterministic finite-domain CSP, resource allocation & linear objective solver |
| | `kits/tools/browser-agent` | `@neusym/kit-browser-agent` | Built | Domain-allowlisted headless browser automation inside `runner@1`, untrusted DOM snapshots in `blobs@1` |

### B. Open Source Core Summary (`145` Apache-2.0 Packages)

- **Core (5):** `core/sdk`, `core/kernel`, `core/loader`, `core/operator`, `core/testkit`
- **Contracts (65):** Every package in `contracts/*`
- **Apps (3):** `apps/cli` (`@neusym/cli`), `apps/server` (`@neusym/server`), `apps/console` (`@neusym/console`)
- **Profiles (1):** `profiles` (`@neusym/profiles`: `test`, `local`)
- **Engines (26):** `a2a-transport/scripted`, `blobs/{fs,memory}`, `bus/inproc`, `cli-harness/{acp,scripted}`, `embedding/openai-compat`, `identity/local-token`, `index/{local-fts,memory}`, `mcp-transport/{http,scripted,stdio}`, `model/{ai-sdk,openai-compat,scripted}`, `notifier/cli`, `queue/{memory,sqlite}`, `runner/{docker,process}`, `store/{memory,sqlite}`, `telemetry/{jsonl,memory}`, `vault/env`
- **Built Kits (43 + 1 shelved `outbox`):**
  - *Runtime:* `cli-executor`, `convergence`, `harness`, `operation-journal`, `procedure-executor`, `resilience`, `sandbox`, `scheduler`, `worker-pool`, `working-state` *(+ shelved `outbox`)*
  - *Tasks:* `completion-gate`, `goals`, `intake`, `planner`, `tasks`
  - *Knowledge:* `constraints`, `ingestion`, `memory`, `ontology`, `retrieval`, `search-keyword`, `search-vector`
  - *Model & Reasoning:* `skills`, `rules`, `validators`
  - *Permissions:* `action-gate`, `approvals`, `budget`, `injection-guard`, `reversibility-gate`, `tenancy`
  - *Tools:* `mcp-bridge`, `secrets`, `tool-gateway`
  - *Collaboration:* `artifacts`, `blackboard`, `delegation`, `workspace-ui`
  - *Assurance:* `audit-ledger`, `diagnostics`, `evals`, `independent-review`, `observability`
- **OSS Examples:** `examples/demo-product` (incl. `@neusym/example-connector-demo` & `status-report`) and `examples/coding-benchmark` (`examples/delivery-blueprint` combines OSS kits with Enterprise `@neusym/kit-saga` and is excluded from clean OSS exports).

---

## 4. Automated Boundary Enforcement & Release Tooling

Neusym does not rely on manual checklists to protect Open-Core boundaries — every invariant is enforced automatically in CI:

| Command | What It Enforces |
|---|---|
| `npm run check:licensing` | Validates exact license metadata across all 177 packages, **zero OSS → EE npm dependencies**, **zero OSS kits requiring EE-only ports**, and **zero OSS profiles binding EE engines**. |
| `npm run pack:oss` | Builds and packs strictly the 145 Apache-2.0 packages into `release/oss/` with `digests.json` and `manifest.json`. |
| `npm run pack:ee` | *Maintainers only — runs in the private monorepo, not in the open-source repository.* Builds and packs strictly the 30 Enterprise Edition packages into `release/ee/`. |
| `npm run pack:release` | Packs all publishable packages together with git commit provenance and full-file SHA-256 digests. |
| `npm run export:oss` | *Maintainers only — runs in the private monorepo; the open-source repository is its output.* Generates a clean standalone Apache-2.0 repository tree in `release/oss-repo/` from committed files only (it refuses uncommitted changes unless given `--allow-dirty`), stripping all EE packages, EE scenario tests, `examples/delivery-blueprint`, `profiles-ee`, `docker-compose.self-host.yml`, `internal/`, and commercial license files. It prunes `package-lock.json` to the OSS workspaces, unlinks references to stripped EE packages, fails on any other broken relative link, then runs a strict IP & license leak audit (`--init-git` optional for single-commit squashed export). |

---

## 5. Upgrading From Open Source (`local`) to Enterprise (`self-host`)

Because your Domain Packs, connectors, and `workspace.yaml` target open `@neusym/contract-*` ports, upgrading from single-node OSS to multi-process Enterprise HA requires **zero application or connector code changes**:

1. Install `@neusym-ee/profiles` and the required Enterprise engine/kit packages.
2. Change `profile: local` → `profile: self-host` in `workspace.yaml` (and configure `DATABASE_URL`, `OPENBAO_TOKEN`, `S3_*`, `OIDC_*`, `NOTIFIER_SECRET`).
3. Optionally append Enterprise kits (`@neusym/kit-proposals`, `@neusym/kit-release-manager`, `@neusym/kit-policy-engine`, `@neusym/kit-saga`, `@neusym/kit-event-router`, `@neusym/kit-a2a-bridge`, etc.) to `kits:` and re-run `neusym plan` + `neusym lock --write`.
