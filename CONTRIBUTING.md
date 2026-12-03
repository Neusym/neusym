# Contributing to Neusym

Thank you for your interest in contributing to **Neusym**, the open runtime and kits for building governed environments for autonomous agents.

## Open Source & Licensing Model

Neusym is open core. The runtime (`core/*`), every contract in `contracts/*`, the shared libraries in `libs/*`, the schemas, the operator apps, the `test` and `local` profiles, the single-node drivers, and the kits for all five authority levels are open source under [Apache-2.0](./LICENSE). The Enterprise Edition (multi-process self-host drivers, plus the governance, coordination and self-learning kits) is commercial and distributed separately. It plugs into the same open `contracts/*` interfaces, nothing open source depends on it, and `npm run check:licensing` enforces both. [docs/guides/open-core-editions.md](./docs/guides/open-core-editions.md) lists which package belongs to which edition.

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

1. **Dependency allow-list (`scripts/boundaries/rules.json`):** Kits may only import `@neusym/sdk` and their declared `@neusym/contract-*` and `@neusym/lib-*` packages. Contracts never import a lib. Apps never import kits or drivers directly.
2. **Determinism:** `core/*`, `contracts/*`, `libs/*`, `kits/*/*`, and `examples/**` forbid ambient wall-clock and randomness globals (`Date.now`, `new Date()`, `Math.random`, `crypto.randomUUID`, etc.). Use `ctx.nowMs()`, `ctx.nowIso()`, and `ctx.nextId()`.
3. **Domain-free platform (`scripts/ci/domain-free.mjs`):** Keep vertical/product vocabulary out of platform roots; domain logic belongs in external Domain Packs.
4. **No raw port/point/event literals:** Kit code must import exported constants from `@neusym/contract-*`.
5. **Sync generated tables:** If you add, move or change a package or manifest (`kit.json`, `driver.json`, `contract.json`), run `npm run sync:docs`. It regenerates the kits, drivers and contracts catalogs, the ARCHITECTURE tables, the editions breakdown and the README tree counts. Do not write package counts anywhere else; `npm run check` fails when a generated table is stale.
6. **Isolation & regression tests:** Every kit must pass standalone isolation tests (`bootKitInIsolation`), and bug fixes should include a regression test.
7. **Kit source layout:** When a kit's `src/index.ts` grows past 500 lines (or 350 with three or more roles), split it into role modules as described in [kits/README.md](./kits/README.md#source-layout-inside-a-kit). Every other source file of a kit, and every source file under `core/*` and `apps/*`, stays within 1,000 lines; `npm run check` fails past it. The one allowance, the server's route table, is in `scripts/boundaries/rules.json` (`sourceLayout`).
