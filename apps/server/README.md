# @nsym/server

Closed-policy, multi-tenant operator HTTP and Server-Sent Events (SSE) server entrypoint (`nsym-server`) for Neusym workspaces.

> **Status: Complete (`125` closed-policy routes in `src/route-policy.ts`, OIDC / local-token Bearer authentication, RBAC roles, `SECURITY_HEADERS`, HMAC-SHA256 replay-checked webhooks, live SSE event streaming, event ingestion & semantic event routes, defect registry, eval suite configuration & live sandbox trials, multi-target proposals & releases, memory governance, blackboard leases/contracts/notes, working-state, convergence, constraints, independent reviews, reversibility policies, durable sagas, A2A v1.0 Agent Card & JSON-RPC, retention pruning, grants & standing seals, actor scopes, external-proxy budget attempts, planner, delegation, versioned targets, and continuous `--watch` worker loop).**

## Endpoints (`125` Closed-Policy Routes)

### Health & Webhooks
- `GET /health` — minimal public readiness probe (`{"status":"ok"}`; exposes no tenant data or kit inventory)
- `POST /webhooks/:source` — HMAC-SHA256 (`X-Nsym-Signature: sha256=<hex>`) signed, timestamp-windowed (`X-Nsym-Timestamp`), replay-checked (`X-Nsym-Event-Id`) trigger intake receiver (supports startup-validated `workerRole` and `agentDefId`)

### Tasks, Workers & Workspace Views
- `GET /tasks` · `POST /tasks` · `GET /tasks/:id` · `POST /tasks/:id/run` · `POST /tasks/:id/cancel` — bounded task listing (`?status=&goalId=&workerRole=&actorId=&includeTrials=true&limit=&afterId=`, actor-scoped for clients) and task lifecycle with authenticated session-id binding (`403 SESSION_OWNER_MISMATCH`), client ownership checks, optional `acceptanceCriteria`, privileged `scopeId`, and explicit task cancellation (`409 TASK_ALREADY_TERMINAL` on terminal tasks)
- `POST /workers/run-pending` · `GET /workers/queues[?role=<role>]...` — operator-only timer/worker tick trigger and per-queue depth inspection (`ready`, `leased`, `dead`) across `tasks` and role queues
- `GET /waiting` — unified snapshot of pending approvals, unresolved `UNKNOWN`/`PREPARED` operations, and event delivery failures
- `GET /workspace` (`?format=html`) · `GET /workspace/runs/:id` · `GET /workspace/tasks/:id/tree` — operator workspace snapshots, run views, and bounded breadth-first delegation task trees (clients may read status-only trees for their own actor-owned tasks)
- `GET /events/stream` — tenant-scoped SSE stream with closed `EVENT_STREAM_FIELDS` payload projection, cursor resume (`Last-Event-ID` or `?afterSeq=`), tail-start default, and global/per-tenant stream caps
- `POST /events/ingest` · `GET /event-routes` · `POST /event-routes` · `POST /event-routes/:id/remove` · `GET /event-routes/decisions` — operator event ingestion (`intake@1`) and hybrid semantic event routing (`event-router@1`, Enterprise)

### Artifacts & Goals
- `GET /artifacts` · `GET /artifacts/:id` · `GET /artifacts/:id/content` — bounded artifact listing (`taskId`, `goalId`, or `key` required), metadata lookup, and size-capped attachment downloads with cold-start secret redaction and safe content types
- `GET /goals` · `POST /goals` · `GET /goals/:id` — bounded goal listing (`status`, `limit`), goal creation, and lookup

### Approvals, Operations & Audit
- `GET /approvals` · `GET /approvals/:id` · `GET /approvals/:id/target-state` · `POST /approvals/:id/decide` — human approval inbox, live target-state hash lookup (`readTargetState`), and bound decision API (`403` on self-approval or insufficient role, `409` on stale/expired/target-state-changed approvals)
- `GET /operations` · `POST /operations/:opKey/reconcile` — external operation inspection and `UNKNOWN`/`PREPARED` reconciliation
- `GET /audit` · `GET /audit/verify[?anchor=<seq>:<hash>]` · `GET /audit/anchor` — hash-chained audit ledger queries, chain verification, and pullable external anchors

### Diagnostics & Defect Registry
- `GET /diagnostics/runs` · `GET /diagnostics/runs/:id` · `GET /diagnostics/reports` — run summaries and grouped failure/refusal/defect reports (`?by=category|haltCode|tool|refusal|manifest|model|defect`)
- `POST /diagnostics/feedback` — actor-scoped run feedback recording
- `GET /diagnostics/sessions` · `GET /diagnostics/sessions/:id` — session listings and detailed session summaries
- `GET /diagnostics/defect-definitions` · `POST /diagnostics/defect-definitions` · `GET /diagnostics/defects` · `POST /diagnostics/defects` — defect taxonomy management and run defect tagging (`404 DEFECT_NOT_DEFINED` / `RUN_NOT_FOUND`)

### Evals & Live Sandbox Trials
- `GET /evals/suites` · `POST /evals/suites/:suite/configure` — list suites and configure `kind`, one-way `heldOut`, one-way `locked`, and `description` (`409 EVAL_SUITE_HELD_OUT_IMMUTABLE` / `EVAL_SUITE_LOCKED`)
- `GET /evals/cases` · `POST /evals/capture` · `POST /evals/suites/:suite/run` · `GET /evals/runs/:evalRunId` — replay eval case capture, execution, and run reports
- `GET /evals/trial-cases` · `POST /evals/trial-cases` · `POST /evals/trial-runs` · `POST /evals/trial-runs/:evalRunId/cancel` — live metered sandbox trial case creation, start, and cancellation

### Proposals & Releases
- `GET /proposals` · `GET /proposals/:id` · `POST /proposals/draft` · `POST /proposals/:id/reject` — inspect, draft, and reject versioned proposals (`agent_def`, `skill`, `rule_table`, `model_route`)
- `GET /releases` · `GET /releases/active` · `GET /releases/:id` · `POST /releases` · `POST /releases/:id/evaluate` · `POST /releases/:id/promote` · `POST /releases/:id/rollback` · `POST /releases/:id/revoke` — full release candidate, replay/async trial gate evaluation, promotion, rollback, and revocation lifecycle

### Memory, Blackboard, Budget & Retention
- `GET /memory/claims` · `GET /memory/claims/:id` · `POST /memory/claims/:id/verify` · `POST /memory/claims/:id/invalidate` — inspect, verify, and invalidate candidate memory claims (`Z14`)
- `GET /blackboard/leases` · `GET /blackboard/contracts` · `GET /blackboard/notes` — inspect active worker path/symbol leases, frozen interface contracts, and shared discovery notes (`blackboard@1`)
- `GET /budget/kill-switch` · `POST /budget/kill-switch` · `GET /budget/scopes/:scopeId` — tenant kill switch controls and scope budget ledger inspection
- `POST /retention/prune` — operator-only per-tenant archival pruning across `tasks`, `feedback`, `evals`, and `events` (keeps summaries and `audit-ledger` intact)

### Grants, Standing Seals & Actor Scopes
- `GET /grants` (`?includeSeals=true`) · `POST /grants` · `POST /grants/:id/revoke` — list (operator/approver), issue, and revoke execution grants (`404 GRANT_NOT_FOUND`)
- `POST /grants/standing-seals` · `POST /grants/standing-seals/:id/revoke` — standing seals, which never cover `commit` (`400 STANDING_SEAL_COMMIT_FORBIDDEN`)
- `GET /scopes?actorId=` · `POST /scopes` · `POST /scopes/:id/revoke` — operator-only actor scope management (a revoked scope id is never granted again: `409 SCOPE_REVOKED`)

### Budget Scopes & External-Proxy Attempts
- `POST /budget/scopes/:scopeId` — set a scope's limits (`maxSteps`, `maxActions`, `maxTokens`, `maxCostUsd`); replaces all limits, so at least one is required and unknown fields are refused (`400 INVALID_BUDGET`)
- `POST /budget/attempts/reserve` · `POST /budget/attempts/:attemptId/settle` · `POST /budget/attempts/:attemptId/uncertain` · `POST /budget/attempts/:attemptId/release` — reserve, settle, park, or release one model attempt for a relay proxy running outside the worker process. A refused reservation is a `409` with a closed code (`TOKENS_RESERVED`, `BUDGET_TOKENS_EXCEEDED`, `BUDGET_COST_EXCEEDED`, `BUDGET_COST_UNPRICED`, `BUDGET_SCOPE_NOT_FOUND`, `KILL_SWITCH_ACTIVE`, `FENCE_STALE`, `FENCE_UNVERIFIABLE`, else `BUDGET_RESERVATION_REFUSED`); `uncertain` on an attempt holding nothing is `404 ATTEMPT_NOT_FOUND`; `release` is idempotent (`released: false` when nothing was held)

### Planner & Delegation
- `GET /plans` · `POST /plans` · `GET /plans/:id` · `POST /plans/:id/revise` · `POST /plans/:id/status` — goal plans whose steps may carry operator-supplied `procedureInput`; parallelism and subtask limits are planner kit config, not plan fields (`400 INVALID_PLAN`), and step prompts obey the task prompt cap
- `GET /delegations` · `POST /delegations/batches` · `GET /delegations/disputes` · `POST /delegations/disputes/:id/resolve` — fan-out batches (`403 STANDING_SEAL_REQUIRED` / `DELEGATION_DENIED` when the delegation guard refuses) and named-arbiter dispute resolution (`403 ARBITER_MISMATCH`)

### Versioned Targets
- `GET /agent-defs` · `POST /agent-defs` · `GET /skills` · `POST /skills` · `GET /rules` · `POST /rules` · `GET /model-routes` · `POST /model-routes` — register (optionally activate) and list versioned agent definitions, skills, rule tables, and model routes (`400 INVALID_SKILL` / `INVALID_RULE_TABLE` / `INVALID_MODEL_ROUTE`); reads are operator/approver, writes operator

### Reliability, Reviews, Reversibility, Sagas & A2A
- `GET /working-states/:scopeId` · `POST /working-states/:scopeId` — read and update external compaction-safe working state (`working-state@1`)
- `GET /convergence/:scopeId` · `POST /convergence/:scopeId/reset` — inspect or reset stage-aware convergence stagnation state (`convergence@1`)
- `GET /constraints` · `POST /constraints` · `POST /constraints/:name/activate` — list, register, and activate versioned deterministic constraint sets (`constraints@1`)
- `GET /reviews` · `POST /reviews` · `GET /reviews/:id` · `POST /reviews/:id/resolve` — list, initiate, inspect, and resolve context-isolated independent reviews (`review@1`)
- `GET /reversibility/policies` · `POST /reversibility/policies` — list and upsert 3-tier undo-price reversibility policies (`reversibility@1`)
- `GET /sagas` · `GET /sagas/:id` · `POST /sagas/:id/compensate` — inspect and trigger reverse-order compensation on durable sagas (`saga@1`, Enterprise)
- `GET /.well-known/agent-card.json` · `POST /a2a/v1/rpc` — Bearer-authenticated A2A v1.0 Agent Card discovery and JSON-RPC 2.0 endpoint (`message/send`, `tasks/get`, `tasks/cancel`; `a2a@1`, Enterprise)

## Embedding a Worker Host (relay proxy pattern)

The `nsym-server` binary loads no host code. A host that meters commercial model APIs outside the sandbox embeds the server instead:

```ts
import { createOperatorServer, openServerWorkspace, runServerWorkerTick } from '@nsym/server';

const ws = await openServerWorkspace(wsDir, {
  runtimeOverrides: {
    runner: {
      // One host socket per session; the identity it serves (tenant, run, task, claim epoch,
      // budget scope) comes from this context, never from headers the container sends.
      relaySocketProvider: async (ctx) => startRelaySocket(ctx),
      onSessionClosed: async ({ sessionId, reason, relaySocketPath }) => stopRelaySocket(sessionId),
    },
  },
});
const http = createOperatorServer({ kernel: ws.kernel, tokens });
await http.listen();
// Worker loop: await runServerWorkerTick(ws.kernel)
```

With `cli-executor` `billingMode: 'external-proxy'`, the relay reserves and settles each upstream call against `budget@1`, either through the embedded kernel's port or, when the relay is a separate process, through `/budget/attempts/*` with an operator token. `test/control-plane-and-relay.test.ts` exercises this path end to end.

## Security Headers, Error Codes & Closed Policy

Every response sets strict security headers (`Content-Security-Policy`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`). Error bodies are `{ "error": "<CODE>", "message": "…" }` strictly validated against the closed `SERVER_ERROR_CODES` set (`src/route-policy.ts`, enforced by `test/route-policy.test.ts`).

An unexpected error is never echoed: the client gets `500 INTERNAL_ERROR`, and the error itself goes to `createOperatorServer`'s `onInternalError(err, { method, path })`. `nsym-server` writes those to stderr with a timestamp and stack, together with failed `--watch` worker ticks (`workerLoop.onError`) and failed automatic event deliveries (`openServerWorkspace`'s `onDeliveryIssue`).

| Code | Status | Typical Cause |
|---|---|---|
| `INVALID_URL` / `INVALID_CURSOR` | 400 | Malformed path/query limits or invalid SSE cursor (must be 1–15 digits) |
| `UNAUTHORIZED` | 401 | Missing or invalid `Authorization: Bearer` token |
| `FORBIDDEN` | 403 | Insufficient role (`operator` / `approver`), self-approval, or client accessing another actor's task/session |
| `TASK_NOT_FOUND` / `ARTIFACT_NOT_FOUND` / `GOAL_NOT_FOUND` / `BUDGET_SCOPE_NOT_FOUND` / `ATTEMPT_NOT_FOUND` / `PLAN_NOT_FOUND` / `GRANT_NOT_FOUND` / `DEFECT_NOT_DEFINED` / `RUN_NOT_FOUND` | 404 | Target resource or ledger does not exist in caller's tenant |
| `EVAL_SUITE_HELD_OUT_IMMUTABLE` / `EVAL_SUITE_LOCKED` / stale approval | 409 | Conflict with immutable suite lock, stale goal revision, or changed target state |
| `ARTIFACT_TOO_LARGE` | 413 | Artifact exceeds `maxArtifactResponseBytes` (default 1 MiB), rejected before reading blob |
| `RATE_LIMITED` / `STREAM_LIMIT_REACHED` | 429 | Per-IP/principal rate limit or SSE connection limit (`64` global / `8` per tenant) exceeded |
| `INTERNAL_ERROR` | 500 | Unmapped internal error (raw message never echoed) |
| `PORT_UNAVAILABLE` / `SERVER_OVERLOADED` / `IDENTITY_PROVIDER_UNAVAILABLE` | 503 | Required kit port unloaded, concurrency cap reached, or `identity@1` provider unreachable |

`GET /artifacts/:id/content` answers `text/plain; charset=utf-8` for text, `application/json` for JSON, and `application/octet-stream` otherwise, always as an attachment. Content decoding as UTF-8 is always redacted via warmed `secrets@1`.

## Event Stream (`GET /events/stream`)

- **Frames:** `id: <seq>`, `event: <type>`, `data: <json>` carrying the envelope plus only scalar fields listed in `EVENT_STREAM_FIELDS`. Starts at tail when no cursor is supplied; resumes via `Last-Event-ID` or `?afterSeq=`. Streams cap at `maxEventStreamSeconds` (900) so clients reconnect and re-authenticate.
- **Global `seq`:** One monotonic counter numbers events across the store while queries filter strictly to the caller's tenant. Treat `seq` as an opaque increasing resume cursor—do not infer loss from gaps.
- **Browser Clients & BFF Pattern:** The server reads tokens exclusively from `Authorization: Bearer` (never cookies or query strings), sends **no CORS headers**, and exposes **no `OPTIONS` route**. Browser applications should read streams via `fetch()` from the same origin or through a Backend-for-Frontend (BFF) / reverse proxy that manages OIDC session cookies and relays `Authorization` + `Last-Event-ID`.

## Environment Variables

| Variable | Effect |
|---|---|
| `NSYM_OPERATOR_TOKEN` | Registers an operator bearer token (`operator`, `approver`, `client`) when using `@nsym/engine-identity-local-token`. |
| `LOCAL_API_TOKEN` | Token accepted by `@nsym/engine-identity-local-token`. |
| `NSYM_TENANT_ID` | Tenant of the registered operator token (default `default`); also default vetting tenant. |
| `NSYM_PACKAGE_LOCK` | Path to `nsym.lock.json` verified before importing kits, engines, contracts, connectors, or domain files. |
| `NSYM_SUPPLY_CHAIN_REGISTRY` | Registry name passed to `supply-chain@1.checkInstall` for pack connectors. |
| `NSYM_SUPPLY_CHAIN_TENANT_ID` | Tenant whose vetting records `checkInstall` reads (default `NSYM_TENANT_ID`, then `default`). |
| `NSYM_WEBHOOKS_JSON` | Inline webhook source config when `--webhooks <file>` is not supplied. |

Programmatic options on `openServerWorkspace(dir, options)` take precedence over environment variables.

## Boundaries

- License: `Apache-2.0`
- Per `scripts/boundaries/rules.json`, `@nsym/server` imports only `core/*` (`@nsym/sdk`, `@nsym/kernel`, `@nsym/loader`, `@nsym/operator`), declared `@nsym/contract-*` packages, and allowed Node built-ins—never kit or engine implementation packages.
