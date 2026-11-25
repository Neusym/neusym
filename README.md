# neusym — Modular Neuro-Symbolic System

> **Status: M0 Baseplate through M9 (`self-host` multi-process profile) + M10+ Catalog Extensions + Declarative YAML Domain Packs + Production MCP (`stdio` & `http`) Drivers + Full R1-0..R1-5 Platform Capabilities (locked held-out suites, async trial release gates, structured taint declassification, multimodal + streaming, hybrid vector retrieval, token-budget context compaction, and multi-target versioned proposals/releases) implemented and verified — all 5 authority levels, 48 built kits, 33 built engines (all 11 `self-host` drivers + `model-ai-sdk` + `embedding-openai-compat` + `mcp-transport-stdio`/`http`), all 35 / 35 catalog scenarios, all 3 / 3 platform proofs, and multi-process `self-host` parity complete.**
> Core runtime (`@nsym/sdk` with pure FIPS 180-4 SHA-256, `@nsym/kernel`, `@nsym/loader` with zero-dependency YAML 1.2 & declarative Domain Packs, `@nsym/testkit`), 51 built contracts (all 51 built, including `embedding@1`, `skills@1`, `rules@1`, `cli-harness@1`, `blackboard@1`, and `mcp-transport@1`), 33 built engine drivers (out of 34 across 14 engine ports), 48 built kits (out of 56 across 9 sections, each with standalone isolation tests), `@nsym/profiles`, both apps (`@nsym/cli` and `@nsym/server`), and full acceptance/unplug/swap/platform-proof/self-host/declarative-domain-pack suites are implemented and verified. Remaining 7 optional kits, 1 shelved kit (`outbox`), and 1 optional engine driver (`runner-firecracker`) keep verified manifest scaffolds until needed. Stored data from before 2026-11-22 (old `halted_*` statuses, old harness checkpoints) is not migrated: delete older development databases (`store-sqlite` itself upgrades its schema to v5 in place).

Neusym is a domain-agnostic, modular neuro-symbolic platform built from **kits**: a thin core, explicit contracts (ports, extension points, events), swappable engines, kits organized into nine sections and loaded purely by package name, and external product packs/connectors. A workspace explicitly declares its authority `level` (`empty | review | draft | execute | commit`) and the kit packages it loads; the kernel enforces each level's required **sockets** (ports, authorities, and named extension-point phases)—never fixed kit ids.

## Repository Shape

```text
neusym/
├── core/        sdk · kernel · loader · testkit  thin runtime; names no kit or product
├── contracts/   <port>/ · points/ · events/    51 contract packages (all 51 built: names, types, phases, capabilities, rules, suites)
├── engines/     <port>/<driver>/               34 drivers (33 built) across 14 unified engine ports (default EngineDefinition export)
├── kits/        <section>/<kit-id>/            56 kits (48 built, one package per kit) sorted into 9 sections:
│                                               runtime · tasks · knowledge · model · reasoning
│                                               permissions · tools · collaboration · assurance
│                  kit.json                     ports, own collections, points/phases, events, authorityFor, configSchema
│                  src/ · test/                 default KitDefinition export + standalone tests (present when built)
├── apps/        cli · server                   operator entrypoints (import core + contracts, never kits or engines)
├── profiles/    @nsym/profiles                 test · local · self-host ({ driver, config, secrets })
├── schemas/     *.schema.json                  JSON Schemas for kit, engine, profile, pack, workspace, connector
├── scenarios/   catalog.json · test/           35 catalog scenarios (v5-01..35) + hardening, unplug & swap proofs
├── scripts/     boundaries · ci                allow-list boundary rules, domain-free check, doc sync, CI gate runner
├── examples/    demo-product/                  neutral external product workspace, pack & fixture connector
├── ARCHITECTURE.md                             canonical architecture, rules & auto-generated manifest tables
└── ROADMAP.md                                  delivery milestones M0–M10+ and build status
```

## Requirements & Quick Commands

Requires **Node.js `>= 22.14.0`**.

```bash
npm install            # Link all workspace packages (uses ^0.1.0, no pnpm-only workspace:*)
npm run verify         # Run all structural, schema, boundary, domain-free & doc-sync checks + build + tests
npm run check          # Run static checks only (manifests, schemas, ports/points/events, SQL, boundaries, doc drift)
npm run build          # Compile TypeScript project references (tsc -b)
npm test               # Build and run all node:test suites
npm run sync:docs      # Regenerate auto-checked tables in ARCHITECTURE.md from JSON manifests
npm run pack:release   # Build, then pack every publishable package into release/ with a digest list
node apps/cli/dist/src/index.js plan examples/demo-product   # Plan the demo workspace (after build)
node apps/cli/dist/src/index.js lock examples/demo-product --write   # Pin package digests in nsym.lock.json
```

Hosts verify package digests before importing any kit, engine, contract or connector code when `NSYM_PACKAGE_LOCK` names a lock file written by `nsym lock` (see [apps/cli](./apps/cli/README.md#package-verification-nsym-lock); the server reads the same variables).

### The learning loop from the command line

Every run is traced, summarized and can be rated; rated runs become eval cases that replay against recorded tool results ([ARCHITECTURE.md §6](./ARCHITECTURE.md#6-the-learning-loop-m15)). With a workspace on a durable store (the `local` profile, or a `bindingOverrides.store` on `@nsym/engine-store-sqlite`):

```bash
nsym run <dir> "Inspect item-1"            # run a task and print its trace tree and summary
nsym runs <dir> --category loop            # recorded runs, filtered by status, category, feedback
nsym report <dir> --by refusal             # failures grouped by category, haltCode, tool, refusal, manifest, model or defect
nsym events <dir> --run <runId>            # the run's event timeline (who and what caused each event)
nsym events <dir> --failures               # deliveries that failed or were set aside
nsym feedback <dir> <runId> down --correction "item-1 is degraded"
nsym eval capture <dir> --suite core --run <runId> --expect-includes degraded
nsym eval run <dir> core --repeats 3       # replay: pass rate, pass^k, fixed and regressed cases
nsym proposals draft <dir> assistant --as ops-1
nsym releases evaluate <dir> <releaseId> --suite held-gate && nsym releases promote <dir> <releaseId> --as ops-1
nsym retention prune <dir> --days 30       # prune old terminal tasks, feedback, recordings & events (keeps summaries & audit)
```

The demo workspace runs offline on the `test` profile with a scripted model: `nsym run examples/demo-product "Inspect item-1" --model-turns <turns.json|yaml>`.

## Building External Domain Products (Consumer Quickstart)

External repositories (coding systems, legal/finance workflows, operations assistants, etc.) consume Neusym strictly as standard npm packages (or packed tarballs from `npm run pack:release`) — zero monorepo checkout required:

1. **Install packages:** Install `@nsym/cli` and/or `@nsym/server`, plus the `@nsym/kit-*` and `@nsym/engine-*` packages your workspace selects. Both `@nsym/cli` and `@nsym/server` depend on `@nsym/profiles`, so built-in profiles (`test`, `local`, `self-host`) resolve automatically.
2. **Define a declarative YAML workspace & Domain Pack (zero custom TypeScript required for rules/ontology/skills/prompts):**
   - Author `workspace.yaml` (or `workspace.json`) naming `level`, `profile`, `kits`, `packs` (local `./packs/.../pack.yaml` or npm-installed `@org/pack-name@1.0.0`), and optional `domain` assets (`ontologyFiles`, `ruleFiles`, `skillFiles`, `triggerFiles`, `seeds` for `agentDefs`/`defectDefinitions`/`policyRules`).
   - Run `npx nsym plan ./my-workspace`, `npx nsym lock ./my-workspace --write` (pins SHA-256 digests of all JS packages **and** local declarative domain files), and `NSYM_PACKAGE_LOCK=./my-workspace/nsym.lock.json npx nsym run ./my-workspace "..." --agent-def my-agent@v1`.
3. **Connect external tools & services:**
   - **MCP servers out of the box:** Load `@nsym/kit-mcp-bridge` with `@nsym/engine-mcp-transport-stdio` (local child-process MCP servers) or `@nsym/engine-mcp-transport-http` (remote Streamable HTTP/SSE MCP servers), declaring schema-pinned tools via `schemaSha256`.
   - **Custom connectors & engines:** Publish standard ESM packages exporting `ConnectorDefinition` (`manifest.json`), `EngineDefinition` (`engine.json`), or `KitDefinition` (`kit.json`) and merge their computed digests with `release/digests.json`.
4. **Run multi-tenant HTTP control plane:** Start `npx nsym-server ./my-workspace --webhooks ./webhooks.yaml --seed-tenant tenant-a --watch`, or embed programmatically via `openServerWorkspace(dir, { seedTenants, runtimeOverrides, packageLockPath })`.

## Documentation

- [ARCHITECTURE.md](./ARCHITECTURE.md) — Dependency boundaries, plug-in/plug-out rules (1–12), runtime invariants (including what observation keeps, invariant 13), and auto-generated kit/level/engine tables
- [ROADMAP.md](./ROADMAP.md) — Delivery milestones `M0–M10+` (including M1.5 · Observe & Improve, M1.6 · Event backbone, M1.7 · Event-started agents and M1.8 · Sessions & capture settings), current completion status, and scenario progression
- Core packages: [core/sdk](./core/sdk/README.md) · [core/kernel](./core/kernel/README.md) · [core/loader](./core/loader/README.md) · [core/testkit](./core/testkit/README.md)
- Apps & example: [apps/cli](./apps/cli/README.md) · [apps/server](./apps/server/README.md) · [examples/demo-product](./examples/demo-product/README.md)
