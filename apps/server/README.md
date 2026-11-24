# @nsym/server

Operator HTTP server entrypoint for Neusym workspaces (implemented in **M4 · Level `commit`**).

## Endpoints

- `GET /health` — minimal public readiness probe (`{"status":"ok"}`; exposes no tenant data or loaded kit inventory)
- `POST /tasks` · `GET /tasks/:id` · `POST /tasks/:id/run` — task lifecycle with authenticated session-id binding (`403 SESSION_OWNER_MISMATCH` if a caller attempts to join another caller's session)
- `GET /approvals` · `GET /approvals/:id` · `POST /approvals/:id/decide` — human approval inbox and decision API (`403` on self-approval or insufficient role, `409` on stale/expired/target-state-changed approvals)
- `GET /operations` · `POST /operations/:opKey/reconcile` — external operation inspection & reconciliation
- `GET /audit` · `GET /audit/verify[?anchor=<seq>:<hash>]` · `GET /audit/anchor` — hash-chained audit ledger queries, chain verification, and the chain head as an anchor to keep outside the store (verification checks anchors given back)
- `POST /webhooks/:source` — HMAC-SHA256 (`X-Nsym-Signature: sha256=<hex>`) signed, timestamp-windowed (`X-Nsym-Timestamp`), replay-checked (`X-Nsym-Event-Id`) trigger intake receiver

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
