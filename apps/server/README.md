# @nsym/server

Operator HTTP server entrypoint for Neusym workspaces (implemented in **M4 · Level `commit`**).

## Endpoints

- `GET /health` — minimal public readiness probe (`{"status":"ok"}`; exposes no tenant data or loaded kit inventory)
- `POST /tasks` · `GET /tasks/:id` · `POST /tasks/:id/run` — task lifecycle with authenticated session-id binding (`403 SESSION_OWNER_MISMATCH` if a caller attempts to join another caller's session)
- `GET /workspace` · `GET /workspace/runs/:id` · `GET /workspace/tasks/:id/tree` — operator workspace snapshots, run views, and bounded breadth-first delegation task trees (clients may read status-only trees for their own actor-owned tasks)
- `GET /artifacts` · `GET /artifacts/:id` · `GET /artifacts/:id/content` — bounded artifact listing (`taskId`, `goalId`, or `key` required), metadata inspection, and size-capped attachment downloads with cold-start secret redaction and safe content types
- `GET /goals` · `GET /goals/:id` — bounded goal listing (`status`, `limit`) and goal lookup
- `GET /budget/kill-switch` · `POST /budget/kill-switch` · `GET /budget/scopes/:scopeId` — tenant kill switch and budget scope ledger inspection
- `GET /approvals` · `GET /approvals/:id` · `POST /approvals/:id/decide` — human approval inbox and decision API (`403` on self-approval or insufficient role, `409` on stale/expired/target-state-changed approvals)
- `GET /operations` · `POST /operations/:opKey/reconcile` — external operation inspection & reconciliation
- `GET /audit` · `GET /audit/verify[?anchor=<seq>:<hash>]` · `GET /audit/anchor` — hash-chained audit ledger queries, chain verification, and the chain head as an anchor to keep outside the store (verification checks anchors given back)
- `POST /webhooks/:source` — HMAC-SHA256 (`X-Nsym-Signature: sha256=<hex>`) signed, timestamp-windowed (`X-Nsym-Timestamp`), replay-checked (`X-Nsym-Event-Id`) trigger intake receiver

## M4 routes: error codes

Error bodies are `{ "error": "<CODE>", "message": "…" }`. Codes come from the closed `SERVER_ERROR_CODES` set (`src/route-policy.ts`). For `GET /workspace/tasks/:id/tree`, `/artifacts…`, `/goals…` and `/budget/scopes/:scopeId`:

| Code | Status | When |
|---|---|---|
| `INVALID_URL` | 400 | Bad path encoding. Tree: `maxDepth` not 0–8 or `maxNodes` not 1–1000. `GET /artifacts`: none of `taskId`, `goalId`, `key`; unknown `kind`; `limit` not 1–200. `GET /goals`: unknown `status`; `limit` not 1–500 |
| `UNAUTHORIZED` | 401 | Missing or invalid `Authorization: Bearer` token |
| `FORBIDDEN` | 403 | Caller has neither `operator` nor `approver` (every route but the tree). Tree: a `client` that does not own the root task |
| `TASK_NOT_FOUND` | 404 | Tree: no such root task |
| `ARTIFACT_NOT_FOUND` | 404 | `GET /artifacts/:id`, `GET /artifacts/:id/content` |
| `GOAL_NOT_FOUND` | 404 | `GET /goals/:id` |
| `BUDGET_SCOPE_NOT_FOUND` | 404 | `GET /budget/scopes/:scopeId`: no ledger for the scope |
| `ARTIFACT_TOO_LARGE` | 413 | Content above `maxArtifactResponseBytes` (default 1 MiB), refused before the blob is read |
| `RATE_LIMITED` | 429 | Per-IP or per-principal request rate exceeded (`Retry-After` set) |
| `INTERNAL_ERROR` | 500 | Any failure without a mapped code; the message is never echoed |
| `PORT_UNAVAILABLE` | 503 | The port the route reads is not loaded: `tasks@1` or `workspace-ui@1` with `getTaskTree`, `artifacts@1`, `secrets@1` (artifact content that is text), `goals@1`, `budget@1` |
| `SERVER_OVERLOADED` | 503 | `maxConcurrentRequests` in flight |
| `IDENTITY_PROVIDER_UNAVAILABLE` | 503 | A bearer that `identity@1` cannot check right now |

`GET /artifacts/:id/content` answers `text/plain; charset=utf-8` for text, `application/json` for JSON and `application/octet-stream` otherwise, always as an attachment. Content that decodes as UTF-8 is redacted whatever content type it was stored under; only bytes that are not UTF-8 are sent unchanged.

## Environment

| Variable | Effect |
|---|---|
| `NSYM_OPERATOR_TOKEN` | Bearer token the entrypoint registers for an operator (roles `operator`, `approver`, `client`). With `@nsym/engine-identity-local-token` bound, it or `LOCAL_API_TOKEN` must be set. |
| `LOCAL_API_TOKEN` | The token `@nsym/engine-identity-local-token` accepts. |
| `NSYM_TENANT_ID` | Tenant of the operator token the entrypoint registers (default `default`); also the default vetting tenant below. |
| `NSYM_PACKAGE_LOCK` | Path to a package digest lock written by `nsym lock <dir> --write`. Every kit, engine, contract and pack connector is checked against it before its code is imported (`PACKAGE_NOT_IN_LOCK`, `PACKAGE_DIGEST_MISMATCH`). Unset: no digest check. |
| `NSYM_SUPPLY_CHAIN_REGISTRY` | When the workspace loads `supply-chain@1`, the registry name passed to `checkInstall` for each pack connector. |
| `NSYM_SUPPLY_CHAIN_TENANT_ID` | The tenant whose vetting records `checkInstall` reads (default `NSYM_TENANT_ID`, then `default`). |
| `NSYM_WEBHOOKS_JSON` | Webhook source configuration, when no webhooks file is given. |

`openServerWorkspace`'s options `packageLockPath`, `supplyChainRegistry` and `supplyChainTenantId` take precedence over these variables.

## Boundaries

Per `scripts/boundaries/rules.json`, `@nsym/server` imports only `core/*` (`@nsym/sdk`, `@nsym/kernel`, `@nsym/loader`), declared `@nsym/contract-*` packages, and Node built-ins—never kit or engine packages directly.
