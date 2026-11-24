# neusym — Modular Neuro-Symbolic System

> **Status: M0 Baseplate through M9 (`self-host` multi-process profile) + M10+ Catalog Extensions (`memory-consolidation`, `knowledge-graph`, `search-graph`, `simulation`, `proposals`, `model-router`) implemented and verified — all 5 authority levels, 43 built kits, 28 built engines (all 11 `self-host` drivers), all 35 / 35 catalog scenarios, all 3 / 3 platform proofs, and multi-process `self-host` parity complete.**
> Core runtime (`@nsym/sdk` with pure FIPS 180-4 SHA-256, `@nsym/kernel`, `@nsym/loader`, `@nsym/testkit`), 45 built contracts (42 port contracts with reusable contract test suites and `Z9–Z14` rules, `@nsym/contract-levels`, and `@nsym/contract-points` + `@nsym/contract-events`, out of 46 total), 28 built engine drivers (out of 30 across 12 engine ports, including all 11 drivers wired in `profiles/self-host.profile.json` plus `model-ai-sdk`), 43 built kits (out of 54 across 9 sections, 0 unbuilt designed kits left, each with standalone isolation tests), `@nsym/profiles`, both apps (`@nsym/cli` and `@nsym/server` with closed-policy routes for tasks, approvals, operations, audit, proposals, releases, evals, diagnostics, memory, kill-switch, workspace UI, and per-tenant retention pruning), `@nsym/example-connector-demo`, and acceptance/unplug/swap/platform-proof/self-host-smoke suites (`35 / 35` catalog scenarios proven + `event-agents` + `self-host-profile-smoke` + all 3 platform proofs) are implemented and verified. Remaining 10 optional kits, 1 shelved kit (`outbox`), and 2 optional engine drivers (`embedding-openai-compat`, `runner-firecracker`) keep verified manifest scaffolds until needed. Stored data from before 2026-11-22 (old `halted_*` statuses, old harness checkpoints) is not migrated: delete older development databases (`store-sqlite` itself upgrades its schema to v5 in place).

Neusym is a domain-agnostic, modular neuro-symbolic platform built from **kits**: a thin core, explicit contracts (ports, extension points, events), swappable engines, kits organized into nine sections and loaded purely by package name, and external product packs/connectors. A workspace explicitly declares its authority `level` (`empty | review | draft | execute | commit`) and the kit packages it loads; the kernel enforces each level's required **sockets** (ports, authorities, and named extension-point phases)—never fixed kit ids.

## Repository Shape

```text
neusym/
├── core/        sdk · kernel · loader · testkit  thin runtime; names no kit or product
├── contracts/   <port>/ · points/ · events/    46 contract packages (45 built: names, types, phases, capabilities, rules, suites)
├── engines/     <port>/<driver>/               30 drivers (28 built) across 12 unified engine ports (default EngineDefinition export)
├── kits/        <section>/<kit-id>/            54 kits (43 built, one package per kit) sorted into 9 sections:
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

The demo workspace runs offline on the `test` profile with a scripted model: `nsym run examples/demo-product "Inspect item-1" --model-turns <turns.json>`.

## Documentation

- [ARCHITECTURE.md](./ARCHITECTURE.md) — Dependency boundaries, plug-in/plug-out rules (1–12), runtime invariants (including what observation keeps, invariant 13), and auto-generated kit/level/engine tables
- [ROADMAP.md](./ROADMAP.md) — Delivery milestones `M0–M10+` (including M1.5 · Observe & Improve, M1.6 · Event backbone, M1.7 · Event-started agents and M1.8 · Sessions & capture settings), current completion status, and scenario progression
- Core packages: [core/sdk](./core/sdk/README.md) · [core/kernel](./core/kernel/README.md) · [core/loader](./core/loader/README.md) · [core/testkit](./core/testkit/README.md)
- Apps & example: [apps/cli](./apps/cli/README.md) · [apps/server](./apps/server/README.md) · [examples/demo-product](./examples/demo-product/README.md)
