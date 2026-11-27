# Neusym Documentation Hub

**Neusym (`nsym`)** is a modular runtime for building **safe, reliable autonomous AI agents**.

In one sentence: **AI models suggest what to do; simple plug-in kits written in deterministic code check permissions, guard secrets, log receipts, pause for humans, and verify results before anything happens.**

> **New here?** Start with **[Start Here: How Neusym Works in Plain English](./start-here.md)** (3-minute read, zero jargon), or jump straight into the **Kit-by-Kit Guide** to inspect any brick one by one.

```mermaid
flowchart LR
    IN["Your App / Webhooks / CLI"] --> KERN["Thin Core Kernel + 60 Open Contracts<br/>(Apache-2.0 · Zero vendor lock-in)"]
    KERN --> KITS["Plug-in Kits (1 Job Each)<br/>44 Open Source · 18 Enterprise"]
    KERN --> ENG["Swappable Backends (Engines)<br/>Local SQLite/Docker ↔ Enterprise Postgres/S3/Firecracker"]
```

---

## Platform At a Glance

| Layer | What It Is | Open Source (`Apache-2.0`) | Enterprise (Commercial) |
|---|---|---:|---:|
| **Core Runtime (`core/`)** | Thin kernel, SDK, YAML loader, operator helpers, testkit | **5** | 0 |
| **Open Contracts (`contracts/`)** | Typed interfaces connecting every piece (ports, events, rules) | **60** | 0 |
| **Plug-in Kits (`kits/`)** | Modular bricks across 9 jobs (56 built + 6 scaffolds) | **44** | **18** |
| **Swappable Engines (`engines/`)** | Databases, queues, vaults, sandboxes, LLM & MCP drivers (15 ports) | **26** | **11** |
| **Apps & Profiles** | `@nsym/cli`, `@nsym/server` (125 routes), `test`/`local` vs `self-host` | **3** | **1** |
| **Total Publishable Packages** | *(+ 2 private test/example packages = 171 workspace packages)* | **139** | **30** |

---

## Choose Your Path

### 1. Start Simple (Plain English)
- **[Start Here: How Neusym Works](./start-here.md)** — The 3-minute plain-English guide: the 4-piece model, 4 safety levels, and "Without vs. With Neusym" examples.
- **[Quickstart Tutorial](./getting-started/quickstart.md)** — Install, run your first governed task offline, and try the coding benchmark in under 10 minutes.
- **[Open-Core Editions (Apache-2.0 vs. Enterprise)](./guides/open-core-editions.md)** — Clear list of what is free Open Source vs. Commercial Enterprise Edition.

### 2. Understand the System (Deep Concepts)
- **[Modular Architecture](./concepts/architecture.md)** — How the kernel isolates kits, evaluates two-phase guards, and prevents bad dependencies.
- **[Authority, Safety & Trust](./concepts/authority-and-safety.md)** — Safety levels (`review` → `commit`), crash-safe journaling, human approvals, undo-cost tiers, and prompt-injection defense.
- **[Coordination & Events](./concepts/coordination-and-events.md)** — Parallel workers, event routing, file locks, AST merging, long-horizon reliability, sagas, and A2A federation.
- **[Knowledge & Self-Learning](./concepts/knowledge-and-learning.md)** — Permission-safe search, memory rules, locked evaluations, and gated rollouts.

### 3. Build & Operate
- **[Domain Packs, MCP Servers & Connectors](./guides/domain-packs-and-connectors.md)** — Build your own product cleanly using YAML packs, MCP servers, or TypeScript connectors.
- **[Self-Host Deployment & HTTP/SSE Control Plane](./operations/deployment-and-api.md)** — Deploy on PostgreSQL, S3, OpenBao, OIDC, OTel, and Firecracker with `@nsym/server`.

### 4. Interactive Reference & Specs
- **Catalogs:** [Kits Catalog](../kits/README.md) · [Engines Catalog](../engines/README.md) · [Contracts Catalog](../contracts/README.md) · [HTTP/SSE API](../apps/server/README.md) · [CLI Reference](../apps/cli/README.md)
- **Specs:** [ARCHITECTURE.md](../ARCHITECTURE.md) · [ROADMAP.md](../ROADMAP.md) · [Engine Tenant Facades](./design/engine-tenant-facades.md) · [Sandbox Trial Evaluation](./design/sandbox-evaluation.md)
