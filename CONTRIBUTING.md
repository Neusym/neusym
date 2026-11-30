# Contributing to Neusym

Thank you for your interest in contributing to **Neusym**, the open runtime and kits for building governed environments for autonomous agents.

## Open Source & Licensing Model

Neusym uses an **Open-Core** model with strict architectural separation (see [docs/guides/open-core-editions.md](./docs/guides/open-core-editions.md)):

- **Open Source Core (`Apache-2.0`, `145` packages, see [LICENSE](./LICENSE)):**
  - `core/*` (`@neusym/sdk`, `@neusym/kernel`, `@neusym/loader`, `@neusym/operator`, `@neusym/testkit`)
  - All `65` `contracts/*` packages and `schemas/*`
  - `apps/cli` (`@neusym/cli`), headless `apps/server` (`@neusym/server`, `129` closed-policy routes), and `apps/tui` (`@neusym/tui`, the terminal operator UI, a client of the server)
  - Local/dev profiles (`test`, `local`) and `26` single-node/open-protocol drivers (`sqlite`, `memory`, `fs`, `local-fts`, `docker`, `openai-compat`, `ai-sdk`, `embedding-openai-compat`, `mcp-transport-{stdio,http,scripted}`, `cli-harness-{acp,scripted}`, `a2a-transport-scripted`)
  - `44` core runtime, task, declarative pack (`rules`, `ontology`, `skills`), knowledge, evaluation, reliability (`working-state`, `convergence`, `constraints`, `reversibility-gate`, `independent-review`), and all 5 authority-level safety kits (`empty` → `commit`)
- **Neusym Enterprise Edition (Commercial, `30` packages, separate distribution):**
  - Multi-process HA & enterprise self-host infrastructure drivers (`@neusym-ee/profiles`, `postgres`, `s3`, `openbao`, `oidc`, `otel-genai`, `webhook`, `firecracker`, `a2a-transport-http`)
  - Automated self-learning (`proposals`, `release-manager`, `memory-consolidation`), enterprise governance & multi-system coordination (`policy-engine`, `supply-chain`, `saga`, `a2a-bridge`, `event-router`, `model-router`, `knowledge-graph`, `search-graph`, `lineage`, `simulation`, `digital-twin`, `model-registry`, `reasoner`, `solver`, `browser-agent`)

All external packs, connectors, and Enterprise packages interoperate strictly through the open Apache-2.0 `contracts/*` interfaces.

## Developer Certificate of Origin (DCO)

By submitting a pull request, you certify under the [Developer Certificate of Origin](https://developercertificate.org/) that you have the right to submit your work under the **Apache License 2.0** (see Section 5 of [LICENSE](./LICENSE)). Please sign off commits with:

```bash
git commit -s -m "feat(scope): short description"
```

## Development Workflow

Requires **Node.js `>= 22.14.0`**.

```bash
npm install          # Link workspace packages
npm run check        # Manifests, schemas, boundaries, determinism, domain-free, licensing & docs sync
npm run build        # Compile TypeScript project references
npm test             # Run all node:test suites
npm run verify       # Full check + build + test gate
```

## Architectural Rules (CI-Enforced)

Before opening a PR, please ensure `npm run verify` passes cleanly:

1. **Dependency allow-list (`scripts/boundaries/rules.json`):** Kits may only import `@neusym/sdk` and their declared `@neusym/contract-*` packages. Apps never import kits or drivers directly.
2. **Determinism:** `core/*`, `contracts/*`, `kits/*/*`, and `examples/**` forbid ambient wall-clock and randomness globals (`Date.now`, `new Date()`, `Math.random`, `crypto.randomUUID`, etc.). Use `ctx.nowMs()`, `ctx.nowIso()`, and `ctx.nextId()`.
3. **Domain-free platform (`scripts/ci/domain-free.mjs`):** Keep vertical/product vocabulary out of platform roots; domain logic belongs in external Domain Packs.
4. **No raw port/point/event literals:** Kit code must import exported constants from `@neusym/contract-*`.
5. **Sync generated tables:** If you add or change a manifest (`kit.json`, `driver.json`, `contract.json`), run `npm run sync:docs`.
6. **Isolation & regression tests:** Every kit must pass standalone isolation tests (`bootKitInIsolation`), and bug fixes should include a regression test.
7. **Kit source layout:** When a kit's `src/index.ts` grows past 500 lines (or 350 with three or more roles), split it into role modules as described in [kits/README.md](./kits/README.md#source-layout-inside-a-kit).
