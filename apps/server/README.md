# @nsym/server

> **Status: Manifest scaffold (planned for M4 · Level `commit`; no `src/` or `test/` yet).**

Operator HTTP server entrypoint planned to provide:
- HTTP approval API (`@nsym/contract-approvals`)
- Task status endpoints (`@nsym/contract-tasks`)
- HMAC-signed, replay-checked webhook intake receiver (`@nsym/contract-intake`, `@nsym/contract-identity`)

## Boundaries

Per `scripts/boundaries/rules.json`, `@nsym/server` may depend only on `core/*` (`@nsym/sdk`, `@nsym/kernel`) and declared `@nsym/contract-*` packages—never directly on kit or engine packages.
