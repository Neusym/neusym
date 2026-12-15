# Open-Core Editions

Neusym is open core: most packages are open source under Apache-2.0, and some are Enterprise packages under a commercial license. This page lists which is which, explains where the line sits and how CI keeps it there, and covers moving an environment from `local` to `self-host`.

## Where the line is

Everything you need to build, check and run a governed environment on one machine is open source ([`LICENSE`](../../LICENSE)):

- the core packages (kernel, loader, SDK, operator helpers, testkit), every contract (ports, extension points and events) and the shared libraries under `libs/`;
- every level from `empty` to `commit`, with every kit a level requires, such as `budget`, `approvals`, `operation-journal` and `audit-ledger`;
- the CLI, the HTTP/SSE server and the terminal UI;
- the `test` and `local` profiles, the drivers they bind, and others such as the MCP transports and `model-ai-sdk`.

Enterprise packages (`LICENSE-EE`) add two kinds of things:

- backends for teams that run many processes on shared infrastructure: the `self-host` profile with its Postgres, S3, OpenBao, OIDC, OpenTelemetry and webhook drivers, plus a Firecracker microVM runner and an HTTPS agent-to-agent transport;
- kits for work that spans an organization or several systems: improvement proposals and gated releases, organization-wide policy and package vetting, rollback across systems, agent federation, model routing, and graph knowledge and formal reasoning.

The line follows one rule: the safety model is open. Every level, and every kit a level requires, is open source, so keeping agents inside the rules never needs a license. Enterprise adds what it takes to run many processes on shared infrastructure, and automation across an organization, on top of the same checks.

Enterprise packages plug into the same open contracts as every other package. No open-source package depends on an Enterprise package, and no open-source kit requires a port that only an Enterprise package provides. An environment built from open kits and an open profile therefore never needs an Enterprise package, and the open-source repository is built without them.

## Enterprise packages

Package names are `@neusym/driver-<id>` for drivers, `@neusym/kit-<id>` for kits, and `@neusym/profiles-ee` for the profile.

| Group | Packages | What they add |
|---|---|---|
| Profile | `profiles-ee` | the `self-host` profile |
| Shared infrastructure | `store-postgres`, `bus-postgres`, `queue-postgres`, `search-index-postgres`, `blobs-s3`, `vault-openbao`, `identity-oidc`, `telemetry-otel-genai`, `notifier-webhook` | state, events, queue and search in Postgres; files in S3-compatible storage; secrets from OpenBao or Vault; OIDC sign-in; OpenTelemetry traces; signed outgoing webhooks |
| Isolation and federation | `runner-firecracker`, `a2a-transport-http` | commands in Firecracker microVMs (preview: its built-in launcher refuses to start a VM yet, see its README); agent-to-agent calls over HTTPS to listed peers |
| Learning loop | `proposals`, `release-manager`, `memory-consolidation` | drafts of better agent definitions, skills, rules and routes from corrections and defects; releases gated by held-out evals, with rollback; related memory claims merged into candidate summaries |
| Governance | `policy-engine`, `supply-chain` | allow and deny rules on who may use which tool on which resource; digest and registry checks before a package is installed |
| Several systems | `saga`, `a2a-bridge`, `event-router` | undoing finished steps across systems in reverse order; tasks to and from other agents over A2A; routing incoming events by rules or by a checked model |
| Models | `model-router`, `model-registry` | versioned routing between models with fallbacks and cost caps; a catalog of models with prices and capabilities |
| Knowledge and reasoning | `knowledge-graph`, `search-graph`, `lineage`, `digital-twin`, `reasoner`, `solver`, `simulation` | entities and relations across sources; graph search; invalidating what was derived from changed data; a mirror of a live system; Datalog rules; constraint solving; dry runs of candidate plans |
| Tools | `browser-agent` | a headless browser limited to listed domains, inside the sandbox runner; you provide the browser driver (a Playwright one is in `deploy/browser-driver`), since the bundled one is a stand-in that loads no page |

## Package counts by layer

`npm run sync:docs` generates this table from the package manifests; do not edit it by hand. The private packages are examples and test scenarios, which are not published.

<!-- BEGIN:AUTO:EDITIONS_BREAKDOWN -->
| Layer | Total | Open Source (`Apache-2.0`) | Enterprise Edition (Commercial) | Private |
|---|---:|---:|---:|---:|
| **Core (`core/*`)** | **5** | **5** (`@neusym/kernel`, `@neusym/loader`, `@neusym/operator`, `@neusym/sdk`, `@neusym/testkit`) | 0 | 0 |
| **Contracts (`contracts/*`)** | **70** | **70** | 0 | 0 |
| **Libs (`libs/*`)** | **7** | **7** | 0 | 0 |
| **Apps (`apps/*`)** | **5** | **5** (`@neusym/builder`, `@neusym/cli`, `neusym`, `@neusym/server`, `@neusym/tui`) | 0 | 0 |
| **Profiles (`profiles*`)** | **2** | **1** (`@neusym/profiles`) | **1** (`@neusym/profiles-ee`) | 0 |
| **Drivers (`drivers/*/*`)** | **39** | **28** | **11** | 0 |
| **Kits (`kits/*/*`)** | **65** | **47** | **18** | 0 |
| **Examples & Scenarios** | **3** | 0 | 0 | **3** (`@neusym/example-connector-demo`, `@neusym/example-status-report`, `@neusym/scenarios`) |
| **Total** | **196** | **163** | **30** | **3** |
<!-- END:AUTO:EDITIONS_BREAKDOWN -->

## What the open-source edition contains

This list is generated too.

<!-- BEGIN:AUTO:OSS_SUMMARY -->
- **Core:** `core/kernel`, `core/loader`, `core/operator`, `core/sdk`, `core/testkit`
- **Contracts:** every package in `contracts/*`
- **Libs:** `libs/kit-helpers` (`@neusym/lib-kit-helpers`), `libs/model-catalog` (`@neusym/lib-model-catalog`), `libs/runner-sessions` (`@neusym/lib-runner-sessions`), `libs/search-bm25` (`@neusym/lib-search-bm25`), `libs/server-protocol` (`@neusym/lib-server-protocol`), `libs/tui-primitives` (`@neusym/lib-tui-primitives`), `libs/workspace-merge` (`@neusym/lib-workspace-merge`)
- **Apps:** `apps/builder` (`@neusym/builder`), `apps/cli` (`@neusym/cli`), `apps/neusym` (`neusym`), `apps/server` (`@neusym/server`), `apps/tui` (`@neusym/tui`)
- **Profiles:** `profiles` (`@neusym/profiles`)
- **Drivers:** `a2a-transport/scripted`, `blobs/{fs,memory}`, `bus/inproc`, `cli-harness/{acp,scripted}`, `embedding/openai-compat`, `identity/local-token`, `mcp-transport/{http,scripted,stdio}`, `model/{ai-sdk,claude-cli,openai-compat,scripted}`, `notifier/{cli,file}`, `queue/{memory,sqlite}`, `runner/{docker,process}`, `search-index/{local-fts,memory}`, `store/{memory,sqlite}`, `telemetry/{jsonl,memory}`, `vault/env`
- **Kits:**
  - *Runtime:* `cli-executor`, `convergence`, `harness`, `operation-journal`, `procedure-executor`, `resilience`, `sandbox`, `scheduler`, `worker-pool`, `working-state`
  - *Tasks:* `admission`, `goals`, `intake`, `planner`, `tasks`
  - *Knowledge:* `ingestion`, `memory`, `ontology`, `retrieval`, `search-keyword`, `search-vector`, `skills`
  - *Reasoning:* `constraints`, `rules`
  - *Safety:* `action-gate`, `approvals`, `budget`, `completion-gate`, `injection-guard`, `reversibility-gate`, `secrets`, `tenancy`, `validators`
  - *Tools:* `mcp-bridge`, `tool-gateway`
  - *Collaboration:* `artifacts`, `blackboard`, `choices`, `delegation`, `workspace-ui`
  - *Assurance:* `alerts`, `audit-ledger`, `diagnostics`, `evals`, `harness-refinement`, `independent-review`, `observability`
<!-- END:AUTO:OSS_SUMMARY -->

The examples, `examples/demo-product` and `examples/coding-benchmark`, use only open-source kits and drivers.

## How CI keeps the line

`npm run check`, which CI runs, includes [`scripts/ci/check-licensing.mjs`](../../scripts/ci/check-licensing.mjs) (alone: `npm run check:licensing`). It fails when:

- a package's `license` field does not match its edition. Enterprise packages are the ones listed in `scripts/release/editions.json`; every other package that is not private must declare `Apache-2.0`.
- an open-source package depends on an Enterprise package;
- code the export publishes imports an Enterprise package: an open-source package's sources or tests, or a scenario test that `editions.json` does not list as Enterprise;
- an open-source kit requires a port that only Enterprise packages provide;
- a profile in `profiles/` binds an Enterprise driver.

The open-source repository is generated by `npm run export:oss`. It copies the committed files without the Enterprise packages, `profiles-ee/`, the Enterprise scenario tests, `LICENSE-EE` and the deployment files in `deploy/` (with the smoke script that runs them), then fails if any Enterprise license reference or broken link is left. `editions.json` and the export script stay in the main repository.

## Moving from `local` to `self-host`

Kits, packs and connectors name ports, not drivers, so the kit list stays the same. What changes:

1. Install `@neusym/profiles-ee` and the Enterprise drivers it binds. The profile package declares no dependencies, so install the drivers yourself (the shared-infrastructure row above).
2. Set `profile: self-host` and run `neusym plan`. A `commit` environment that used `store-sqlite`, `bus-inproc`, `queue-sqlite`, `blobs-fs`, `vault-env` and `notifier-file` on `local` now plans to:

   ```text
     "drivers": {
       "store": "store-postgres",
       "bus": "bus-postgres",
       "notifier": "notifier-webhook",
       "model": "model-openai-compat",
       "blobs": "blobs-s3",
       "vault": "vault-openbao",
       "queue": "queue-postgres"
     },
   ```

3. Store the secrets in OpenBao, give the process the AppRole secret id in `OPENBAO_SECRET_ID`, and point the profile's `.internal` addresses at your services ([Deployment and Operations](../operations/deployment-and-api.md#self-hosting)).
4. Run `neusym lock --write` again. The lock file holds a digest of every loaded package, and the drivers changed.

Data does not move with the profile. No tool copies a `local` SQLite store into Postgres; a `self-host` environment starts with an empty database.

Enterprise kits go in like any other kit: add the line and run `neusym plan`. The [Kit Catalog](../../kits/README.md) marks which kits are Enterprise.
