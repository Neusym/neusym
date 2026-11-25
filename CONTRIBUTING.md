# Contributing to Neusym

Thank you for your interest in contributing to **Neusym**, the modular neuro-symbolic agent runtime.

## Open Source & Licensing Model

Neusym uses an **Open-Core** model with strict architectural separation:

- **Open Source Core (`Apache-2.0`, see [LICENSE](./LICENSE)):**
  - `core/*` (`@nsym/sdk`, `@nsym/kernel`, `@nsym/loader`, `@nsym/testkit`)
  - All `contracts/*` and `schemas/*`
  - `apps/cli` (`@nsym/cli`) and headless `apps/server` (`@nsym/server`)
  - Local/dev profiles (`test`, `local`) and single-node/connectivity engines (`sqlite`, `memory`, `fs`, `docker`, `openai-compat`, `ai-sdk`, `mcp-transport-stdio/http`)
  - Core runtime, task, declarative pack (`rules`, `ontology`, `skills`), knowledge, evaluation, and all 5 authority-level safety kits (`empty` → `commit`)
- **Neusym Enterprise Edition (Commercial, separate distribution):**
  - Multi-process HA & enterprise self-host infrastructure drivers (`postgres`, `s3`, `openbao`, `oidc`, `otel-genai`, `webhook`, `firecracker`)
  - Automated self-learning (`proposals`, `release-manager`, `memory-consolidation`), enterprise governance (`policy-engine`, `supply-chain`), graph/simulation/routing kits, the Operator & Learning Web Cockpit, and vertical domain environments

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

1. **Dependency allow-list (`scripts/boundaries/rules.json`):** Kits may only import `@nsym/sdk` and their declared `@nsym/contract-*` packages. Apps never import kits or engines directly.
2. **Determinism:** `core/*`, `contracts/*`, `kits/*/*`, and `examples/**` forbid ambient wall-clock and randomness globals (`Date.now`, `new Date()`, `Math.random`, `crypto.randomUUID`, etc.). Use `ctx.nowMs()`, `ctx.nowIso()`, and `ctx.nextId()`.
3. **Domain-free platform (`scripts/ci/domain-free.mjs`):** Keep vertical/product vocabulary out of platform roots; domain logic belongs in external Domain Packs.
4. **No raw port/point/event literals:** Kit code must import exported constants from `@nsym/contract-*`.
5. **Sync generated tables:** If you add or change a manifest (`kit.json`, `engine.json`, `contract.json`), run `npm run sync:docs`.
6. **Isolation & regression tests:** Every kit must pass standalone isolation tests (`bootKitInIsolation`), and bug fixes should include a regression test.
