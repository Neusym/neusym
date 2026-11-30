# Neusym Documentation Hub

**Neusym (`neusym`)** is an open runtime and kit library for building **governed environments**: places where autonomous AI agents do real work under rules you can check. An environment is one workspace folder holding the kits it runs, its domain packs and its trial suites, locked by digest ([What an Environment Is](../README.md#what-an-environment-is)).

In one sentence: **AI models suggest what to do; simple plug-in kits written in deterministic code check permissions, guard secrets, log receipts, pause for humans, and verify results before anything happens.**

> **New here?** Start with **[Start Here: How Neusym Works in Plain English](./start-here.md)** (3-minute read, zero jargon), or jump straight into the **[Kit-by-Kit Guide](../kits/README.md)** to inspect any brick one by one.

```mermaid
flowchart LR
    IN["Your App / Webhooks / CLI"] --> KERN["Thin Core Kernel + 65 Open Contracts<br/>(Apache-2.0 · Zero vendor lock-in)"]
    KERN --> KITS["Plug-in Kits (1 Job Each)<br/>44 Open Source · 18 Enterprise"]
    KERN --> ENG["Swappable Backends (Drivers)<br/>Local SQLite/Docker ↔ Enterprise Postgres/S3/Firecracker"]
```

---

## Platform At a Glance

| Layer | What It Is | Open Source (`Apache-2.0`) | Enterprise (Commercial) |
|---|---|---:|---:|
| **Core Runtime (`core/`)** | Thin kernel, SDK, YAML loader, operator helpers, testkit | **5** | 0 |
| **Open Contracts (`contracts/`)** | Typed interfaces connecting every piece (ports, events, rules) | **65** | 0 |
| **Plug-in Kits (`kits/`)** | Modular bricks across 9 jobs (61 built + 1 shelved) | **44** | **18** |
| **Swappable Drivers (`drivers/`)** | Databases, queues, vaults, sandboxes, LLM & MCP drivers (15 ports) | **26** | **11** |
| **Apps & Profiles** | `@neusym/cli`, `@neusym/server` (131 routes), `@neusym/console`, `test`/`local` vs `self-host` | **4** | **1** |
| **Total Publishable Packages** | *(includes 1 example connector, `@neusym/example-connector-demo`; + 2 private test/example packages = 177 workspace packages)* | **145** | **30** |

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
- **[Self-Host Deployment & HTTP/SSE Control Plane](./operations/deployment-and-api.md)** — Deploy on PostgreSQL, S3, OpenBao, OIDC, OTel, and Firecracker with `@neusym/server`.

### 4. Interactive Reference & Specs
- **Catalogs:** [Kits Catalog](../kits/README.md) · [Drivers Catalog](../drivers/README.md) · [Contracts Catalog](../contracts/README.md) · [HTTP/SSE API](../apps/server/README.md) · [CLI Reference](../apps/cli/README.md) · [Operator Console](../apps/console/README.md)
- **Specs:** [ARCHITECTURE.md](../ARCHITECTURE.md) · [ROADMAP.md](../ROADMAP.md) · [Driver Tenant Facades](./design/driver-tenant-facades.md) · [Sandbox Trial Evaluation](./design/sandbox-evaluation.md)
