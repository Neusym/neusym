# Neusym Documentation Hub

**Neusym (`neusym`)** is an open runtime and kit library for building **governed environments**: places where autonomous AI agents do real work under rules you can check. An environment is one workspace folder holding the kits it runs, its domain packs and its trial suites, locked by digest ([What an Environment Is](../README.md#what-an-environment-is)).

In one sentence: **AI models suggest what to do; simple plug-in kits written in deterministic code check permissions, guard secrets, log receipts, pause for humans, and verify results before anything happens.**

> **New here?** Start with **[Start Here: How Neusym Works in Plain English](./getting-started/start-here.md)** (3-minute read, zero jargon), or jump straight into the **[Kit-by-Kit Guide](../kits/README.md)** to inspect any brick one by one.

```mermaid
flowchart LR
    IN["Your App / Webhooks / CLI"] --> KERN["Thin Core Kernel + 65 Open Contracts<br/>(Apache-2.0 · Zero vendor lock-in)"]
    KERN --> KITS["Plug-in Kits (1 Job Each)<br/>44 Open Source · 18 Enterprise"]
    KERN --> ENG["Swappable Backends (Drivers)<br/>Local SQLite/Docker ↔ Enterprise Postgres/S3/Firecracker"]
```

---

## Platform At a Glance

| Layer | What It Is |
|---|---|
| **Core Runtime (`core/`)** | Thin kernel, SDK, YAML loader, operator helpers, testkit |
| **Open Contracts (`contracts/`)** | Typed interfaces connecting every piece (ports, events, rules) — [catalog](../contracts/README.md) |
| **Plug-in Kits (`kits/`)** | Modular bricks across nine jobs — [catalog](../kits/README.md) |
| **Swappable Drivers (`drivers/`)** | Databases, queues, vaults, sandboxes, LLM & MCP drivers, one folder per port — [catalog](../drivers/README.md) |
| **Apps & Profiles** | `@neusym/cli`, `@neusym/server`, `@neusym/tui`; the `test` and `local` profiles (open source) and `self-host` (Enterprise) |

Which packages are open source and which are Enterprise, with counts generated from the manifests: [Open-Core Editions](./guides/open-core-editions.md#2-complete-edition-breakdown).

---

## Choose Your Path

### 1. Start Simple (Plain English)
- **[Start Here: How Neusym Works](./getting-started/start-here.md)** — The 3-minute plain-English guide: the 4-piece model, 4 safety levels, and "Without vs. With Neusym" examples.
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
- **Catalogs:** [Kits Catalog](../kits/README.md) · [Drivers Catalog](../drivers/README.md) · [Contracts Catalog](../contracts/README.md) · [HTTP/SSE API](../apps/server/README.md) · [CLI Reference](../apps/cli/README.md) · [Terminal UI](../apps/tui/README.md)
- **Specs:** [ARCHITECTURE.md](../ARCHITECTURE.md) · [Driver Tenant Facades](./design/driver-tenant-facades.md) · [Sandbox Trial Evaluation](./design/sandbox-evaluation.md)
