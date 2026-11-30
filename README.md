# Neusym — Governed Environments for Autonomous Agents

**An open runtime and a library of kits for building governed environments: places where AI agents do real work under rules you can check.**

> **Status:** Complete across all **5** authority levels (`empty` → `review` → `draft` → `execute` → `commit`), **5** core packages (`sdk`, `kernel`, `loader`, `operator`, `testkit`), **65 / 65** built open contracts, **37 / 37** built engine drivers across **15** unified ports (including `runner-docker`, `runner-firecracker`, `cli-harness-acp`, `mcp-transport-{stdio,http}`, `a2a-transport-http`, and PostgreSQL/S3/OpenBao/OIDC/OTel self-host drivers), **61** built kits (+ **1** shelved = **62** across **9** sections), **131** closed-policy `@neusym/server` HTTP/SSE routes, full `@neusym/cli`, the `@neusym/console` operator UI, **35 / 35** catalog failure scenarios, **4 / 4** platform proofs, and CI-enforced Open-Core licensing (**145** `Apache-2.0` OSS · **30** Commercial Enterprise · **2** private).

Neusym (`neusym`) builds and runs **governed environments** for autonomous agents. Inside an environment, probabilistic models and external agent harnesses propose plans, edits, and actions; a thin, I/O-free, deterministic **symbolic kernel** and manifest-confined **kits** enforce graduated authority ceilings, write-ahead journaling, parameter/target-state-bound human approvals, taint isolation, and locked held-out evaluation gates. Models propose and deterministic code decides: that split is the modular neuro-symbolic design, and the runtime itself names no domain.

```mermaid
flowchart LR
    EXT["External Domain Packs<br/>workspace.yaml · pack.yaml<br/>MCP & Custom Connectors"] --> HOSTS["@neusym/cli · @neusym/server<br/>(131 Closed-Policy Routes + SSE)"]
    HOSTS --> CORE["@neusym/kernel (I/O-Free) · @neusym/sdk · @neusym/loader<br/>65 Open Apache-2.0 Contracts (Ports · Points · Events · Z1-Z14)"]
    CORE --> KITS["62 Modular Kits across 9 Sections<br/>Authority · Taint · Journal · Approvals · Reliability<br/>Planner · Blackboard · Knowledge · Evals · Self-Learning"]
    CORE --> ENG["37 Swappable Engine Drivers (15 Ports)<br/>Local OSS (SQLite · Docker · ACP · MCP) ↔<br/>Enterprise HA (Postgres · S3 · OpenBao · OIDC · Firecracker)"]
```

---

## What an Environment Is

An environment is a world agents work in, the rules they work under, and the checks that say whether the work was done. In Neusym it is one workspace folder that can be planned, locked, shared and versioned:

| Part | What it is | Declared in |
|---|---|---|
| Rules | The authority level and the kits that enforce it: approvals, budgets, taint, journal, review | `workspace.yaml`: `level`, `kits`, `grants` |
| World & tools | One domain's terms, rules, skills, connectors and MCP tools | Domain packs: `pack.yaml` and its `domain` files |
| Checks | Tasks paired with a check each, run by the `evals` kit | Trial suites in a pack's `domain.seeds.trialSuites` |
| Backends | Where state, files, secrets and sandboxes live: SQLite and Docker on a laptop, Postgres and Firecracker in production | `profile` (`test`, `local`, `self-host`) and `bindingOverrides` |
| Lock | SHA-256 digests of every package and domain file, so the environment that runs is the one you reviewed | `neusym.lock.json`, written by `neusym lock` |

Kits are the parts: each kit adds one rule or capability, and an environment loads only the kits it lists. This repository holds the runtime and the kits, not finished environments. Those are domain-specific and live in their own repositories (see [Domain Packs, MCP Servers & Custom Connectors](./docs/guides/domain-packs-and-connectors.md)); `examples/` holds reference ones.

---

## Documentation Hub

Start with **[docs/README.md](./docs/README.md)** for guided reading paths, architecture diagrams, and copy-pasteable YAML, TypeScript, CLI, and HTTP examples:

- **Getting Started:** [Quickstart & First Governed Run](./docs/getting-started/quickstart.md)
- **Core Concepts:** [Modular Neuro-Symbolic Architecture](./docs/concepts/architecture.md) · [Graduated Authority, Safety & Trust](./docs/concepts/authority-and-safety.md) · [Event Backbone, Coordination & Reliability](./docs/concepts/coordination-and-events.md) · [Knowledge, Memory & Falsifiable Self-Learning](./docs/concepts/knowledge-and-learning.md)
- **Guides:** [Domain Packs, MCP Servers & Custom Connectors](./docs/guides/domain-packs-and-connectors.md) · [Open-Core Editions (`Apache-2.0` vs. Enterprise)](./docs/guides/open-core-editions.md)
- **Operations & Reference:** [Self-Host Deployment, HTTP/SSE API & CLI Playbook](./docs/operations/deployment-and-api.md) · [ARCHITECTURE.md](./ARCHITECTURE.md) · [ROADMAP.md](./ROADMAP.md)

---

## Repository Shape

```text
neusym/
├── core/        sdk · kernel · loader · operator · testkit   thin runtime; names no kit or product
├── contracts/   <port>/ · levels/ · points/ · events/        65 open contract packages (all 65 built, Apache-2.0)
├── engines/     <port>/<driver>/                             37 built drivers across 15 unified engine ports
├── kits/        <section>/<kit-id>/                          62 kits (61 built, 1 shelved) in 9 sections:
│                                                               runtime · tasks · knowledge · model · reasoning
│                                                               permissions · tools · collaboration · assurance
├── apps/        cli · server · console                       operator entrypoints and the console UI the server serves (import core + contracts, never kits/engines)
├── profiles/    @neusym/profiles                             Apache-2.0 OSS profiles: test · local
├── profiles-ee/ @neusym-ee/profiles                          Enterprise Edition profile: self-host (Postgres, S3, OpenBao, OIDC, OTel, Webhook)
├── schemas/     *.schema.json                                JSON Schemas for kit, engine, profile, pack, workspace, connector
├── scenarios/   catalog.json · test/                         35 catalog scenarios (v5-01..35) + 4 platform proofs + acceptance & swap tests
├── examples/    demo-product · coding-benchmark              runnable reference workspace & real-repo A/B benchmark
├── docs/        getting-started · concepts · guides · operations · design   full documentation hub & design specs
├── scripts/     boundaries · ci · release                    allow-list boundary, domain-free, licensing, doc-sync, pack & OSS export gates
├── ARCHITECTURE.md                                           canonical specification, rules 1-12 & auto-synced manifest tables
└── ROADMAP.md                                                delivery milestones M0-M10+, packaging & hardening, R1 & reliability/coordination waves
```

---

## Licensing & Open-Core Editions

Neusym uses a CI-enforced **Open-Core** model across **177** workspace packages (**145** `Apache-2.0` OSS · **30** Commercial Enterprise · **2** private test/example packages) — see **[Open-Core Editions Guide](./docs/guides/open-core-editions.md)** for the full package matrix:

- **Open Source Core (`Apache-2.0`, [LICENSE](./LICENSE)):** All `5` `core/*` packages, **all `65` `contracts/*` packages**, `schemas/*`, `@neusym/cli`, headless `@neusym/server`, `@neusym/console`, `@neusym/profiles` (`test` & `local`), `26` local/test/open-protocol engines (`memory`, `sqlite`, `fs`, `local-fts`, `docker`, `openai-compat`, `ai-sdk`, `embedding-openai-compat`, `mcp-transport-{stdio,http,scripted}`, `cli-harness-{acp,scripted}`, `a2a-transport-scripted`), `44` kits covering all **5 authority levels** (`empty` → `commit`), structured taint declassification, `working-state`, `convergence`, `constraints`, `reversibility-gate`, `independent-review`, `blackboard` leases, `ast-merge-3way`, schema-pinned MCP, hybrid vector + FTS retrieval, locked held-out replay/trial `evals`, `examples/demo-product`, and `examples/coding-benchmark`.
- **Enterprise Edition (Commercial, `LICENSE-EE`):** Multi-process HA VPC drivers (`@neusym-ee/profiles`, `store/bus/queue/index-postgres`, `blobs-s3`, `vault-openbao`, `identity-oidc`, `telemetry-otel-genai`, `notifier-webhook`, `runner-firecracker`, `a2a-transport-http`), automated closed-loop self-learning (`proposals`, `release-manager`, `memory-consolidation`), enterprise governance & multi-system coordination (`policy-engine`, `supply-chain`, `saga`, `a2a-bridge`, `event-router`, `model-router`, `knowledge-graph`, `search-graph`, `lineage`, `simulation`) and the reasoning, model-lifecycle and automation kits (`reasoner`, `solver`, `digital-twin`, `model-registry`, `browser-agent`).

Zero OSS → Enterprise package dependencies or port coupling are enforced automatically by `npm run check:licensing`.

---

## Requirements & Quick Commands

Requires **Node.js `>= 22.14.0`**.

```bash
npm install             # Link all workspace packages
npm run verify          # Run all static checks (schemas, boundaries, domain-free, licensing, docs sync) + build + full test suite
npm run check           # Static checks only
npm run check:licensing # Verify Apache-2.0 / Enterprise Edition package metadata and edition boundaries
npm run build           # Compile TypeScript project references (tsc -b)
npm test                # Build and run all node:test suites
npm run sync:docs       # Regenerate auto-checked manifest tables in ARCHITECTURE.md
npm run pack:oss        # Pack Apache-2.0 OSS packages only into release/oss/
npm run pack:ee         # Pack Enterprise Edition packages only into release/ee/
npm run pack:release    # Pack all publishable packages with git provenance & SHA-256 digests
npm run export:oss      # Export a clean standalone Apache-2.0 repository with IP/license leak audit
```

### Quick Smoke Run & Real-Repo Benchmark

```bash
# Plan, digest-lock, and run the offline demo workspace
node apps/cli/dist/src/index.js plan examples/demo-product
node apps/cli/dist/src/index.js lock examples/demo-product --write

# Run the real-repo A/B coding benchmark (offline scripted or live LLM + Docker)
node examples/coding-benchmark/run-benchmark.mjs --mode scripted --repeats 3
```

---

## Building External Domain Products (Consumer Quickstart)

External repositories consume Neusym strictly as standard npm packages (or packed tarballs from `npm run pack:release`) — zero monorepo checkout required:

1. **Install packages:** Install `@neusym/cli` and/or `@neusym/server`, plus the `@neusym/kit-*` and `@neusym/engine-*` packages your workspace declares. Add `@neusym-ee/profiles` and Enterprise kits/engines when deploying multi-process HA self-host stacks.
2. **Author a declarative YAML workspace & Domain Pack:** Define `workspace.yaml`, `pack.yaml`, `ontologyFiles`, `ruleFiles`, `skillFiles`, `triggerFiles`, and idempotent `domain.seeds` (`agentDefs`, `defectDefinitions`, `versionedConstraintSets`, `reversibilityPolicies`, `budgetScopes`, `standingSeals`, `grants`, `actorScopes`, `trialSuites`) — zero core edits.
3. **Connect tools & verify digests:** Wire local/remote MCP servers via `@neusym/kit-mcp-bridge` (`schemaSha256`-pinned) or custom `ConnectorDefinition` packages, pin every file with `npx neusym lock ./my-workspace --write`, and enforce `NEUSYM_PACKAGE_LOCK=./my-workspace/neusym.lock.json`.
4. **Operate via CLI or HTTP/SSE:** Run `npx neusym-server ./my-workspace --port 8787 --watch` (`131` closed-policy RBAC routes + `GET /events/stream` SSE) or embed programmatically via `openServerWorkspace`.

---

## Catalog & Package Indexes

- **Docs & Specs:** [docs/README.md](./docs/README.md) · [ARCHITECTURE.md](./ARCHITECTURE.md) · [ROADMAP.md](./ROADMAP.md) · [CONTRIBUTING.md](./CONTRIBUTING.md) · [SECURITY.md](./SECURITY.md)
- **Catalogs:** [kits/README.md](./kits/README.md) (`62` kits) · [engines/README.md](./engines/README.md) (`37` engines across `15` ports) · [contracts/README.md](./contracts/README.md) (`65` contracts) · [profiles/README.md](./profiles/README.md)
- **Core Packages:** [core/sdk](./core/sdk/README.md) · [core/kernel](./core/kernel/README.md) · [core/loader](./core/loader/README.md) · [core/operator](./core/operator/README.md) · [core/testkit](./core/testkit/README.md)
- **Apps & Examples:** [apps/cli](./apps/cli/README.md) · [apps/server](./apps/server/README.md) · [apps/console](./apps/console/README.md) · [examples/demo-product](./examples/demo-product/README.md) · [examples/coding-benchmark](./examples/coding-benchmark/README.md)
- **Design Notes:** [engine-tenant-facades.md](./docs/design/engine-tenant-facades.md) · [sandbox-evaluation.md](./docs/design/sandbox-evaluation.md)
