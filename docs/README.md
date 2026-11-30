# Neusym Documentation

Neusym is an open runtime and a library of kits for building governed environments: places where AI agents do real work under rules you can check. An environment is one folder that declares a level, the kits it runs, its backends and its domain packs ([What an Environment Is](../README.md#what-an-environment-is)).

## Read These First

1. [Start Here](./getting-started/start-here.md): the idea in plain words, without code.
2. [Quickstart](./getting-started/quickstart.md): install, then run a governed task offline.
3. [Build an Environment](./guides/build-an-environment.md): start from seven kits, then plug kits in and out as the job needs.

After that, read what your work calls for.

## Guides

How to do one thing, step by step.

- [Build an Environment](./guides/build-an-environment.md): choose a level, plug in kits by category, swap parts, lock the result.
- [Domain Packs and Connectors](./guides/domain-packs-and-connectors.md): give the agent a world: your terms, rules, tools, MCP servers and trial suites.
- [Deployment and Operations](./operations/deployment-and-api.md): profiles and backends, self-hosting, the HTTP server, day-to-day work with the CLI.
- [Open-Core Editions](./guides/open-core-editions.md): what is open source and what is Enterprise.

## Concepts

How Neusym works underneath.

- [Architecture](./concepts/architecture.md): the kernel, contracts, kits and drivers, how a tool call is checked, and the rules `neusym plan` enforces.
- [Authority and Safety](./concepts/authority-and-safety.md): levels, grants, approvals, the operation journal, untrusted text, secrets and audit.
- [Coordination and Events](./concepts/coordination-and-events.md): how work starts and runs, workers and executors, several agents on one job, long-running work.
- [Knowledge and Learning](./concepts/knowledge-and-learning.md): search and memory, evals, and how an environment improves.

## Reference

- Catalogs: [Kits](../kits/README.md) · [Drivers](../drivers/README.md) · [Contracts](../contracts/README.md) · [Profiles](../profiles/README.md)
- Apps: [CLI](../apps/cli/README.md) · [HTTP/SSE server](../apps/server/README.md) · [Terminal UI](../apps/tui/README.md)
- Examples: [demo-product](../examples/demo-product/README.md) · [coding-benchmark](../examples/coding-benchmark/README.md)
- Specification: [ARCHITECTURE.md](../ARCHITECTURE.md) holds the full rule set and the generated manifest tables.

## Design Records

Decisions written when a part was designed. Read them before changing that part.

- [Tenant-Bound Driver Facades](./design/driver-tenant-facades.md): how the kernel keeps a kit from reaching another tenant's data through a driver.
- [Trial Runs for Evals](./design/sandbox-evaluation.md): how evals run a candidate live in a sandbox, with its own budget.
