# Neusym — Governed Environments for Autonomous Agents

**An open runtime and a library of kits for building governed environments: places where AI agents do real work under rules you can check.**

You do not need to learn the whole library to build one. Kits come in nine categories, each covering one kind of job: safety, tools, knowledge, checking the work, and so on. Pick how much the agent may do, plug in the kits your job needs, and leave out the ones it does not. `neusym plan` checks every change before an agent runs and names anything that is missing.

## Build an Environment

The smallest environment that runs an agent is seven kits in one file:

```yaml
level: review          # read only: the agent can look and answer, not change anything
profile: test          # in-memory backends; `local` keeps state in SQLite and files on disk

kits:
  - "@neusym/kit-harness@0.1.0"          # runs the agent loop: model, tool, model
  - "@neusym/kit-tasks@0.1.0"            # tracks each task and run
  - "@neusym/kit-tool-gateway@0.1.0"     # every tool call passes through here
  - "@neusym/kit-budget@0.1.0"           # caps spend, tokens and steps
  - "@neusym/kit-secrets@0.1.0"          # keeps keys out of prompts and answers
  - "@neusym/kit-tenancy@0.1.0"          # keeps each tenant's data apart
  - "@neusym/kit-injection-guard@0.1.0"  # outside text cannot trigger writes

grants:
  systemStore: [tenancy]
```

From there you change it one line at a time:

- **Unplug** a kit and `neusym plan` names the rule it was holding up. Without `budget`, nothing caps spend before a tool call or a model step, so the plan fails.
- **Plug in** what the job needs: memory and search from `knowledge`, MCP servers from `tools`, parallel workers from `runtime`, evals from `assurance`.
- **Swap** a part: run an external coding agent CLI instead of the built-in model loop, or move from in-memory backends to SQLite, and the other kits stay as they are.
- **Step up** a level: `draft`, `execute` and `commit` each add a few kits. At `commit`, high-stakes actions wait until a person approves the exact details.

[Build an Environment](./docs/guides/build-an-environment.md) walks through each step with real `neusym plan` output.

---

## What an Environment Is

An environment is a world agents work in, the rules they work under, and the checks that say whether the work was done. In Neusym it is one workspace folder that can be planned, locked, shared and versioned:

| Part | What it is | Declared in |
|---|---|---|
| Rules | The level and the kits that enforce it: budgets, approvals, untrusted-text defense, the journal, review | `workspace.yaml`: `level`, `kits`, `grants` |
| World and tools | One domain's terms, rules, skills, connectors and MCP tools | Domain packs: `pack.yaml` and its domain files |
| Checks | Tasks paired with a check each, run by the `evals` kit | Trial suites in a pack |
| Backends | Where state, files, secrets and sandboxes live: SQLite and Docker on a laptop, Postgres, S3 and OpenBao in production (Firecracker microVMs in preview) | `profile` (`test`, `local`, `self-host`) and `bindingOverrides` |
| Lock | A SHA-256 digest of every package and domain file, so code that changed after review does not load | `neusym.lock.json`, written by `neusym lock` |

Kits are the parts: each kit adds one rule or capability, and an environment loads only the kits it lists. This repository holds the runtime and the kits, not finished environments. Those belong to one domain each and live in their own repositories ([Domain Packs and Connectors](./docs/guides/domain-packs-and-connectors.md)); `examples/` holds three reference ones.

---

## How It Works

The model proposes and deterministic code decides. A model, or an external agent such as a coding CLI, suggests a plan, an edit or a tool call. Before anything happens, a small kernel with no I/O of its own runs the checks that the environment's kits register: is the action within the level, within budget, free of untrusted input, granted, approved. From the `execute` level up, writes to outside systems go through a journal first, so a timeout cannot turn into a duplicate. The runtime names no domain; everything domain-specific comes from packs.

```mermaid
flowchart LR
    PACKS["Domain packs<br/>terms · rules · tools · MCP"] --> HOSTS["CLI · HTTP server · terminal UI"]
    HOSTS --> CORE["Kernel, SDK and loader<br/>open contracts: ports, extension points, events"]
    CORE --> KITS["Kits in nine categories<br/>safety · tools · knowledge · runtime · ..."]
    CORE --> DRIVERS["Drivers, one slot per port<br/>SQLite · Docker · MCP on a laptop<br/>Postgres · S3 · OpenBao in production"]
```

[Architecture](./docs/concepts/architecture.md) explains the parts, and [Authority and Safety](./docs/concepts/authority-and-safety.md) explains the checks.

---

## Status

Every level from `review` to `commit` works end to end. The kernel, the contracts, every kit and every driver are built; the CLI, the HTTP/SSE server and the terminal UI are complete. The failure scenarios in `scenarios/` (double refunds, prompt injection, false "done", runaway spend and others) run in CI, and CI also enforces the layer boundaries, the domain-free rule and the open-core license split.

---

## Documentation

Start with **[docs/README.md](./docs/README.md)**. In order:

1. [Start Here](./docs/getting-started/start-here.md): the idea in plain words.
2. [Quickstart](./docs/getting-started/quickstart.md): install and run a governed task offline.
3. [Build an Environment](./docs/guides/build-an-environment.md): plug kits in and out.

Then the concepts ([Architecture](./docs/concepts/architecture.md) · [Authority and Safety](./docs/concepts/authority-and-safety.md) · [Coordination and Events](./docs/concepts/coordination-and-events.md) · [Knowledge and Learning](./docs/concepts/knowledge-and-learning.md)) and the guides ([Domain Packs and Connectors](./docs/guides/domain-packs-and-connectors.md) · [Deployment and Operations](./docs/operations/deployment-and-api.md) · [Run an Environment Unattended](./docs/guides/run-unattended.md) · [Open-Core Editions](./docs/guides/open-core-editions.md)).

---

## Repository Shape

```text
neusym/
├── core/        sdk · kernel · loader · operator · testkit   thin runtime; names no kit or product
├── contracts/   <port>/ · levels/ · points/ · events/        70 open contract packages (Apache-2.0)
├── libs/        <name>/ (@neusym/lib-<name>)                 7 shared libraries: code that kits, drivers and apps import (contracts never do)
├── drivers/     <port>/<driver>/                             28 drivers across 15 driver ports
├── kits/        <section>/<kit-id>/                          47 kits in 8 sections:
│                                                               runtime · tasks · knowledge · model · reasoning
│                                                               safety · tools · collaboration · assurance
├── apps/        cli · server · tui · builder · neusym        operator entrypoints and the terminal UI that talks to the server (import core + contracts, never kits/drivers)
├── profiles/    @neusym/profiles                             Apache-2.0 OSS profiles: test · local
├── schemas/     *.schema.json                                JSON Schemas for kit, driver, contract, profile, pack, workspace, connector
├── scenarios/   catalog.json · test/                         27 catalog scenarios + 5 platform proofs + acceptance & swap tests
├── examples/    demo-product · coding-benchmark              runnable reference workspace & real-repo A/B benchmark
├── docs/        getting-started · concepts · guides · operations · design   documentation and design records
├── scripts/     boundaries · ci · release                    allow-list boundary, domain-free, licensing, doc-sync, pack & OSS export gates
└── ARCHITECTURE.md                                           canonical specification, rules 1-12 & auto-synced manifest tables
```

---

## Requirements and Commands

Requires **Node.js `>= 22.14.0`**.

```bash
git clone https://github.com/Neusym/neusym.git && cd neusym
npm install             # Link all workspace packages
npm run build           # Compile TypeScript project references (tsc -b)
npm run clean           # Delete every build folder (dist/), stale outputs of deleted sources too
npm test                # Build and run all node:test suites
npm run check           # Static checks: schemas, boundaries, domain-free, licensing, generated docs
npm run verify          # check + build + the full test suite
npm run sync:docs       # Regenerate the generated tables, catalogs and counts
npm run check:licensing # Verify the Apache-2.0 / Enterprise package split
npm run pack:oss        # Rebuild from clean, pack the Apache-2.0 packages into release/oss/
npm run pack:release    # Rebuild from clean, pack all publishable packages with git provenance and SHA-256 digests
```

Plan, lock and run the demo environment, and run the coding benchmark offline:

```bash
node apps/cli/dist/src/index.js plan examples/demo-product
node apps/cli/dist/src/index.js lock examples/demo-product --write
node examples/coding-benchmark/run-benchmark.mjs --mode scripted --repeats 3
```

---

## Using Neusym from Your Own Repository

An environment for a real domain lives in its own repository and uses Neusym as ordinary npm packages. They are not on the npm registry yet; until they are, install the tarballs that `npm run pack:oss` writes to `release/oss/`.

1. **Install** `@neusym/cli` (and `@neusym/server` if you want the HTTP API), plus the `@neusym/kit-*` and `@neusym/driver-*` packages your workspace lists.
2. **Write** `workspace.yaml` ([Build an Environment](./docs/guides/build-an-environment.md)), by hand or with the environment builder (`neusym-build`, [apps/builder](./apps/builder/README.md)), and a domain pack with your terms, rules, tools and trial suites ([Domain Packs and Connectors](./docs/guides/domain-packs-and-connectors.md)). No change to Neusym itself is needed.
3. **Check and lock** it: `npx neusym plan ./my-env`, then `npx neusym lock ./my-env --write`, and run with `NEUSYM_PACKAGE_LOCK=./my-env/neusym.lock.json` so nothing changed after review can load.
4. **Run** it from the CLI (`npx neusym run ./my-env "<task>"`) or serve it over HTTP/SSE (`npx neusym-server ./my-env`), and operate it from the terminal UI (`neusym-tui`) ([Deployment and Operations](./docs/operations/deployment-and-api.md)).

---

## Licensing & Open-Core Editions

Every package is either open source or Enterprise: **163** open source (`Apache-2.0`) and **30** Enterprise (`LICENSE-EE`), besides 3 private examples and test scenarios that are not published. CI keeps the line clean: no open-source package depends on an Enterprise one (`npm run check:licensing`). [Open-Core Editions](./docs/guides/open-core-editions.md) lists every package.

- **Open source (`Apache-2.0`, [LICENSE](./LICENSE)):** the core packages, every contract, the shared libraries, the schemas, the CLI, the server, the terminal UI, the environment builder, the `test` and `local` profiles with their drivers, the kits for every level from `review` to `commit`, and both examples.
- **Enterprise Edition (commercial, `LICENSE-EE`):** the `self-host` profile and its production drivers (Postgres, S3, OpenBao, OIDC, OpenTelemetry, webhook notifier, A2A over HTTP, and Firecracker in preview: its launcher does not start VMs yet), and kits for automated improvement (`proposals`, `release-manager`, `memory-consolidation`), governance and cross-system work (`policy-engine`, `supply-chain`, `saga`, `a2a-bridge`, `event-router`), richer knowledge (`knowledge-graph`, `search-graph`, `lineage`, `digital-twin`), reasoning (`reasoner`, `solver`, `simulation`), models (`model-router`, `model-registry`) and `browser-agent` (which runs a browser driver you provide, such as the Playwright one in `deploy/browser-driver`; its bundled driver is a stand-in that loads no page).

---

## Catalogs and Package Indexes

- **Docs and specs:** [docs/README.md](./docs/README.md) · [ARCHITECTURE.md](./ARCHITECTURE.md) · [CONTRIBUTING.md](./CONTRIBUTING.md) · [SECURITY.md](./SECURITY.md)
- **Catalogs:** [kits/README.md](./kits/README.md) · [drivers/README.md](./drivers/README.md) · [contracts/README.md](./contracts/README.md) · [profiles/README.md](./profiles/README.md)
- **Core packages:** [core/sdk](./core/sdk/README.md) · [core/kernel](./core/kernel/README.md) · [core/loader](./core/loader/README.md) · [core/operator](./core/operator/README.md) · [core/testkit](./core/testkit/README.md)
- **Apps and examples:** [apps/cli](./apps/cli/README.md) · [apps/server](./apps/server/README.md) · [apps/tui](./apps/tui/README.md) · [apps/builder](./apps/builder/README.md) · [apps/neusym](./apps/neusym/README.md) · [examples/demo-product](./examples/demo-product/README.md) · [examples/coding-benchmark](./examples/coding-benchmark/README.md)
- **Design records:** [Tenant-Bound Driver Facades](./docs/design/driver-tenant-facades.md) · [Trial Runs for Evals](./docs/design/sandbox-evaluation.md)
