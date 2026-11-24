# @nsym/server

Operator HTTP server entrypoint for Neusym workspaces (implemented in **M4 · Level `commit`**).

## Endpoints

- `GET /health` — minimal public readiness probe (`{"status":"ok"}`; exposes no tenant data or loaded kit inventory)
- `POST /tasks` · `GET /tasks/:id` · `POST /tasks/:id/run` — task lifecycle with authenticated session-id binding (`403 SESSION_OWNER_MISMATCH` if a caller attempts to join another caller's session)
- `GET /approvals` · `GET /approvals/:id` · `POST /approvals/:id/decide` — human approval inbox and decision API (`403` on self-approval or insufficient role, `409` on stale/expired/target-state-changed approvals)
- `GET /operations` · `POST /operations/:opKey/reconcile` — external operation inspection & reconciliation
- `GET /audit` · `GET /audit/verify[?anchor=<seq>:<hash>]` · `GET /audit/anchor` — hash-chained audit ledger queries, chain verification, and the chain head as an anchor to keep outside the store (verification checks anchors given back)
- `POST /webhooks/:source` — HMAC-SHA256 (`X-Nsym-Signature: sha256=<hex>`) signed, timestamp-windowed (`X-Nsym-Timestamp`), replay-checked (`X-Nsym-Event-Id`) trigger intake receiver

## Boundaries

Per `scripts/boundaries/rules.json`, `@nsym/server` imports only `core/*` (`@nsym/sdk`, `@nsym/kernel`, `@nsym/loader`), declared `@nsym/contract-*` packages, and Node built-ins—never kit or engine packages directly.
