# neusym — Modular Neuro-Symbolic System

> **Status: M0 Baseplate through M9 (`self-host` multi-process profile) + M10+ Catalog Extensions + Platform Plan v5.0 (Declarative YAML Domain Packs, Production MCP `stdio`/`http`, Persistent Runner Sessions, Role Queues, `cli-executor`, `procedure-executor`, `blackboard`, Live Sandbox Trials, SSE Stream, Defect Registry) + Full R1-0..R1-5 Platform Capabilities (locked held-out suites, async trial release gates, structured taint declassification, multimodal + streaming, hybrid vector retrieval, token-budget context compaction, and multi-target versioned proposals/releases) + Open-Core Licensing implemented and verified — all 5 authority levels, 48 built kits, 33 built engines across 14 ports, all 51 built contracts, all 35 / 35 catalog scenarios, all 4 / 4 platform proofs, and multi-process `self-host` parity complete.**
> Core runtime (`@nsym/sdk` with pure FIPS 180-4 SHA-256, `@nsym/kernel`, `@nsym/loader` with zero-dependency YAML 1.2 & declarative Domain Packs, `@nsym/testkit`), 51 built contracts (all 51 built, including `embedding@1`, `skills@1`, `rules@1`, `cli-harness@1`, `blackboard@1`, and `mcp-transport@1`), 33 built engine drivers (out of 34 across 14 engine ports), 48 built kits (out of 56 across 9 sections, each with standalone isolation tests), `@nsym/profiles` (`test`, `local`) + `@nsym-ee/profiles` (`self-host`), both apps (`@nsym/cli` and `@nsym/server` with 100 closed-policy HTTP/SSE routes), and full acceptance/unplug/swap/platform-proof/self-host/declarative-domain-pack suites are implemented and verified. Remaining 7 optional kits, 1 shelved kit (`outbox`), and 1 optional engine driver (`runner-firecracker`) keep verified manifest scaffolds until needed. Stored data from before 2026-11-22 (old `halted_*` statuses, old harness checkpoints) is not migrated: delete older development databases (`store-sqlite` itself upgrades its schema to v5 in place).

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
│                  kit.json · README.md         ports, own collections, points/phases, events, authorityFor, configSchema
│                  src/ · test/                 default KitDefinition export + standalone tests (present when built)
├── apps/        cli · server                   operator entrypoints (import core + contracts, never kits or engines)
├── profiles/    @nsym/profiles                 Apache-2.0 OSS profiles: test · local ({ driver, config, secrets })
├── profiles-ee/ @nsym-ee/profiles              Enterprise Edition profile: self-host (Postgres, S3, OpenBao, OIDC, OTel, Webhook)
├── schemas/     *.schema.json                  JSON Schemas for kit, engine, profile, pack, workspace, connector
├── scenarios/   catalog.json · test/           35 catalog scenarios (v5-01..35) + 4 platform proofs + hardening, unplug & swap tests
├── scripts/     boundaries · ci · release      allow-list boundary rules, domain-free, licensing, doc sync, pack & OSS export
├── examples/    demo-product/                  neutral external product workspace, pack & fixture connector
├── docs/        design/                        design specs (engine tenant facades, sandbox trial evaluation)
├── ARCHITECTURE.md                             canonical architecture, rules & auto-generated manifest tables
└── ROADMAP.md                                  delivery milestones M0–M10+, v5.0 & R1 capabilities
```

## Licensing & Open-Core Editions

Neusym uses an **Open-Core** model across `152` workspace packages (`124` OSS + `26` Enterprise Edition + `2` private test/example packages):

- **Open Source Core (`Apache-2.0`, [LICENSE](./LICENSE)):** All `core/*` runtime packages, all `51` `contracts/*` packages, `@nsym/cli`, `@nsym/server`, `@nsym/profiles` (`test` & `local`), local/test/standard engine drivers (`memory`, `sqlite`, `fs`, `docker`, `openai-compat`, `ai-sdk`, `embedding-openai-compat`, `mcp-transport-{stdio,http}`), and `41` kits covering all 5 authority levels (`empty` → `commit`), taint declassification, schema-pinned MCP, vector search, sandbox trials, and declarative YAML packs.
- **Enterprise Edition (`LICENSE-EE`, commercial):** Multi-process HA self-host drivers (`@nsym-ee/profiles`, `store/bus/queue/index-postgres`, `blobs-s3`, `vault-openbao`, `identity-oidc`, `telemetry-otel-genai`, `notifier-webhook`, `runner-firecracker`) and enterprise governance/learning kits (`proposals`, `release-manager`, `policy-engine`, `supply-chain`, `model-router`, `knowledge-graph`, `search-graph`, `lineage`, `memory-consolidation`, `simulation`, plus frozen EE scaffolds).

Edition boundaries and zero OSS → EE leakage are enforced automatically by `npm run check:licensing`.

## Requirements & Quick Commands

Requires **Node.js `>= 22.14.0`**.

```bash
npm install            # Link all workspace packages (uses ^0.1.0, no pnpm-only workspace:*)
npm run verify         # Run all structural, schema, boundary, domain-free, licensing & doc-sync checks + build + tests
npm run check          # Run static checks only (manifests, schemas, ports/points/events, SQL, boundaries, licensing, doc drift)
npm run check:licensing # Verify Apache-2.0 / Enterprise Edition package metadata and edition boundaries
npm run build          # Compile TypeScript project references (tsc -b)
npm test               # Build and run all node:test suites
npm run sync:docs      # Regenerate auto-checked tables in ARCHITECTURE.md from JSON manifests
npm run pack:release   # Build, then pack every publishable package into release/ with a digest list
npm run pack:oss       # Pack Apache-2.0 OSS packages only into release/oss/
npm run pack:ee        # Pack Enterprise Edition packages only into release/ee/
node apps/cli/dist/src/index.js plan examples/demo-product   # Plan the demo workspace (after build)
node apps/cli/dist/src/index.js lock examples/demo-product --write   # Pin package & domain-asset digests in nsym.lock.json
```

Hosts verify package digests before importing any kit, engine, contract or connector code when `NSYM_PACKAGE_LOCK` names a lock file written by `nsym lock` (see [apps/cli](./apps/cli/README.md#package-verification-nsym-lock); the server reads the same variables).

### The Learning Loop from the Command Line

Every run is traced, summarized and can be rated or tagged with structured defects; rated runs and defects become replay or sandbox trial eval cases and versioned proposals ([ARCHITECTURE.md §6](./ARCHITECTURE.md#6-the-learning-loop-m15--m7--m8--r1)). With a workspace on a durable store (the `local` profile, or a `bindingOverrides.store` on `@nsym/engine-store-sqlite`):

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

External repositories (operations assistants, legal/finance workflows, automation systems, etc.) consume Neusym strictly as standard npm packages (or packed tarballs from `npm run pack:release`) — zero monorepo checkout required:

1. **Install packages:** Install `@nsym/cli` and/or `@nsym/server`, plus the `@nsym/kit-*` and `@nsym/engine-*` packages your workspace selects. Both `@nsym/cli` and `@nsym/server` depend on `@nsym/profiles` (`test`, `local`); add `@nsym-ee/profiles` for the `self-host` multi-process profile.
2. **Define a declarative YAML workspace & Domain Pack (zero custom TypeScript required for rules/ontology/skills/prompts):**
   - Author `workspace.yaml` (or `workspace.json`) naming `level`, `profile`, `kits`, `packs` (local `./packs/.../pack.yaml` or npm-installed `@org/pack-name@1.0.0`), and optional `domain` assets (`ontologyFiles`, `ruleFiles`, `skillFiles`, `triggerFiles`, `seeds` for `agentDefs`/`defectDefinitions`/`policyRules`).
   - Run `npx nsym plan ./my-workspace`, `npx nsym lock ./my-workspace --write` (pins SHA-256 digests of all JS packages **and** local declarative domain files), and `NSYM_PACKAGE_LOCK=./my-workspace/nsym.lock.json npx nsym run ./my-workspace "..." --agent-def my-agent@v1`.
3. **Connect external tools & services:**
   - **MCP servers out of the box:** Load `@nsym/kit-mcp-bridge` with `@nsym/engine-mcp-transport-stdio` (local child-process MCP servers) or `@nsym/engine-mcp-transport-http` (remote Streamable HTTP/SSE MCP servers), declaring schema-pinned tools via `schemaSha256`.
   - **Custom connectors & engines:** Publish standard ESM packages exporting `ConnectorDefinition` (`manifest.json`), `EngineDefinition` (`engine.json`), or `KitDefinition` (`kit.json`) and merge their computed digests with `release/digests.json`.
4. **Run multi-tenant HTTP control plane:** Start `npx nsym-server ./my-workspace --webhooks ./webhooks.yaml --seed-tenant tenant-a --watch`, or embed programmatically via `openServerWorkspace(dir, { seedTenants, runtimeOverrides, packageLockPath })`.

## Documentation

- **Architecture & Delivery:** [ARCHITECTURE.md](./ARCHITECTURE.md) · [ROADMAP.md](./ROADMAP.md) · [CONTRIBUTING.md](./CONTRIBUTING.md) · [SECURITY.md](./SECURITY.md)
- **Catalog Indexes:** [kits/README.md](./kits/README.md) (`56` kits) · [engines/README.md](./engines/README.md) (`34` engines across `14` ports) · [contracts/README.md](./contracts/README.md) (`51` contracts) · [profiles/README.md](./profiles/README.md)
- **Core Packages:** [core/sdk](./core/sdk/README.md) · [core/kernel](./core/kernel/README.md) · [core/loader](./core/loader/README.md) · [core/operator](./core/operator/README.md) · [core/testkit](./core/testkit/README.md)
- **Apps & Example:** [apps/cli](./apps/cli/README.md) · [apps/server](./apps/server/README.md) · [examples/demo-product](./examples/demo-product/README.md)
- **Design Notes:** [engine-tenant-facades.md](./docs/design/engine-tenant-facades.md) · [sandbox-evaluation.md](./docs/design/sandbox-evaluation.md)
