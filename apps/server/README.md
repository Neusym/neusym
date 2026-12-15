# @neusym/server

Closed-policy, multi-tenant operator HTTP and Server-Sent Events (SSE) server entrypoint (`neusym-server`) for Neusym workspaces.

> **Status: Complete (the closed-policy routes in `src/route-policy.ts`, OIDC / local-token Bearer authentication, RBAC roles plus fine-grained route permissions, `SECURITY_HEADERS`, HMAC-SHA256 replay-checked webhooks, live SSE event streaming, event ingestion & semantic event routes, defect registry, eval suite configuration & live sandbox trials, multi-target proposals & releases, memory governance, blackboard leases/contracts/notes, working-state, convergence, constraints, independent reviews, reversibility policies, durable sagas, A2A v1.0 Agent Card & JSON-RPC, retention pruning, grants & standing seals, actor scopes, external-proxy budget attempts, planner, delegation, versioned targets, `UNKNOWN`-operation and stalled-saga sweeps, worker drain, zero-downtime workspace reload (`POST /admin/reload`), and continuous `--watch` worker loop).**

## Endpoints (Closed-Policy Routes)

### Health & Webhooks
- `GET /livez` · `GET /health` — public liveness: `200 {"status":"ok"}` while the process answers (no tenant data, no kit inventory)
- `GET /readyz` — public readiness: asks every bound driver with a `checkReady` hook (`kernel.checkReadiness`: the Postgres store with one round trip, OpenBao's `sys/health`, the OIDC signing keys; `readinessTimeoutMs`, 2 s each) and, with `--watch`, whether the worker loop runs and its latest tick succeeded. `200 {"status":"ready","checks":{...}}` or `503 {"status":"not_ready","checks":{"store":"failed",...}}`: the body names checks only; the codes and messages go to `onReadinessChange` (the CLI logs them when readiness changes). An answer is reused for one second, so many probes cost one check
- `GET /metrics` — Prometheus text (0.0.4) behind a scrape token of its own (`metricsToken`, `NEUSYM_METRICS_TOKEN`; `404` without one, `401` for any other token, an operator's included): `neusym_http_requests_total{method,route,status}`, `neusym_sse_active_streams`, `neusym_worker_tick_duration_seconds` (histogram), `neusym_worker_tick_failures_total`, `neusym_operations_unknown` (across the tenants the server knows, read at most every 15 s, at most 200 tenants), and `process_*` memory and CPU. No tenant id becomes a label
- There is no web page: the operator UI is the terminal UI, `@neusym/tui` (`neusym-tui`), a client of the routes below. It holds the Bearer token in memory only and sends it as `Authorization: Bearer`; it sees what that token's roles allow.
- `POST /webhooks/:source` — HMAC-SHA256 (`X-Neusym-Signature: sha256=<hex>`) signed, timestamp-windowed (`X-Neusym-Timestamp`), replay-checked (`X-Neusym-Event-Id`) trigger intake receiver (supports startup-validated `workerRole` and `agentDefId`)

### Tasks, Workers & Workspace Views
- `GET /tasks` · `POST /tasks` · `GET /tasks/:id` · `POST /tasks/:id/run` · `POST /tasks/:id/cancel` — bounded task listing (`?status=&goalId=&workerRole=&actorId=&includeTrials=true&includeShadow=true&limit=&afterId=`, actor-scoped for clients; held-out replay tasks, created in `shadow` mode, are listed and readable by operators only, with `includeShadow=true`) and task lifecycle with authenticated session-id binding (`403 SESSION_OWNER_MISMATCH`), client ownership checks, optional `acceptanceCriteria`, privileged `scopeId`, and explicit task cancellation (`409 TASK_ALREADY_TERMINAL` on terminal tasks). With `intake@1` loaded, `POST /tasks` admits the task through it as the caller's own producer `api:<tenant>:<actor>` (see `POST /events/ingest`), so its admission guards, rate limit and context stamping apply as to every other task source: a refusal answers `403` with intake's code, a refused task input (`WORKER_ROLE_NOT_CREATABLE`, `INVALID_TASK_INPUT`, ...) the same status as without intake. `POST /tasks` with `run: true` and `POST /tasks/:id/run` wait for the run at most `syncRunWaitMs` (`NEUSYM_SYNC_RUN_WAIT_MS`, default 30 s, under the 60 s a proxy commonly allows): a run that ends within it is answered as before (`201` with the task, `200`); past it the answer is `202` with the task as it stands, `run: { taskId, status: "running", runId }` and `Location: /tasks/:id` to poll, and the run goes on, holding its kernel through a reload until it ends
- `POST /workers/run-pending` · `GET /workers/queues[?role=<role>]...` — operator-only timer/worker tick trigger and per-queue depth inspection (`ready`, `leased`, `dead`) across `tasks` and role queues
- `POST /workers/drain` — platform admin only (role `platform_admin`; it stops the whole process, every tenant's work): stops leasing new jobs and waits up to `timeoutMs` (body, optional) for in-flight runs (`workers@1` `drain`; `503 PORT_UNAVAILABLE` when the worker kit has no `drain`)
- With `--watch` (`workerLoop`), the server runs a worker tick (`runWorkerSweepTick` from `@neusym/operator`, which the CLI's `work` runs too; `runServerWorkerTick` runs one by hand) on an adaptive timer: idle ticks back off from 50 ms up to `--worker-interval-ms` (default 2000 ms), queue notifications (`queue@1` `subscribe`) wake it at once, and each tick also sweeps `UNKNOWN` operations and stalled saga compensations for every tenant it knows: those of the configured tokens and webhooks, the seed tenants (`--seed-tenant`, `NEUSYM_SEED_TENANTS`, or `workerLoop.tenantIds`), and every tenant that has authenticated since start, OIDC bearers included. Once a minute (and on the first tick) it also looks in the store for tenants with events (`kernel.scanEventTenants`: the whole log first, then what was added since, by any replica), and that tick sweeps them too, so a write left `UNKNOWN` by a crash is settled after a restart even if its tenant makes no request. Each tenant is swept on its own: one that fails is reported (`workerLoop.onError`) and the others are still swept. With `workerLoop.pruneCompleted` (`NEUSYM_QUEUE_PRUNE_AFTER_DAYS`) the loop also deletes closed queue jobs (`done`, `dead`) older than that, once an hour, through the bound `queue@1` driver's host-only `pruneCompleted` (so `GET /workers/queues` stops counting dead jobs older than that)(`queue-memory`, `queue-sqlite` and `queue-postgres` can); a driver that cannot, or a prune that fails, is reported to `onError` each time a prune is due, and the tick goes on
- `POST /signals/resolve` (operator) — wakes the tasks parked on an `external.*` signal: `{ kind, ref, resolutionId, taskId? }` publishes `signal.resolved` once per `resolutionId` (`201`; the same id again answers `200` with `duplicate: true` and publishes nothing, `409 SIGNAL_RESOLUTION_MISMATCH` for another signal). The signal carries no outcome: a woken step reads the real state itself (a procedure step calls its tool again). Any kind outside `external.*` belongs to a kit and is refused (`403 SIGNAL_KIND_RESERVED`); malformed input answers `400 INVALID_SIGNAL`
- `GET /waiting` — unified snapshot of pending approvals, unresolved `UNKNOWN`/`PREPARED` operations, and event delivery failures
- `GET /notices[?status=pending|acknowledged&kind=<kind>]` · `POST /notices/:id/ack` — operator only: the tenant's notices (approvals asked for, alerts, escalations), oldest first, and acknowledging one (`200 { notice }`; `409 NOTICE_ALREADY_ACKNOWLEDGED`, `404 NOTICE_NOT_FOUND`, `400 INVALID_NOTICE_FILTER`). Served only through a notifier whose inbox outlives the process (capability `durable`, such as `notifier-file`, which the `local` profile binds); with one that keeps notices in this process's memory (`notifier-cli`) both answer `501 NOTICES_NOT_KEPT`, and with no notifier loaded `503 PORT_UNAVAILABLE`
- `GET /workspace` (`?format=html`) · `GET /workspace/runs/:id` · `GET /workspace/tasks/:id/tree` — operator workspace snapshots, run views, and bounded breadth-first delegation task trees (clients may read status-only trees for their own actor-owned tasks)
- `GET /events/stream` — tenant-scoped SSE stream with closed `EVENT_STREAM_FIELDS` payload projection, cursor resume (`Last-Event-ID` or `?afterSeq=`), tail-start default, and global/per-tenant stream caps
- `POST /events/ingest` · `GET /event-routes` · `POST /event-routes` · `POST /event-routes/:id/remove` · `GET /event-routes/decisions` — operator event ingestion (`intake@1`) and hybrid semantic event routing (`event-router@1`, Enterprise). Without `source` and `producerToken`, an event is ingested as the caller's own producer `api:<tenant>:<actor>` (the tenant URL-escaped), with a token the server holds and registers for that tenant only (`maxApiProducerTokens` of them, shared with `POST /tasks`, least recently used dropped); webhook source names may not start with `api:`

### Artifacts & Goals
- `GET /artifacts` · `GET /artifacts/:id` · `GET /artifacts/:id/content` — bounded artifact listing (`taskId`, `goalId`, or `key` required), metadata lookup, and size-capped attachment downloads with cold-start secret redaction and safe content types
- `GET /goals` · `POST /goals` · `GET /goals/:id` — bounded goal listing (`status`, `limit`, repeatable `label=key=value`), goal creation (with optional `labels`, `400 INVALID_GOAL` when malformed), and lookup

### Approvals, Operations & Audit
- `GET /approvals` · `GET /approvals/:id` · `GET /approvals/:id/target-state` · `POST /approvals/:id/decide` — human approval inbox, live target-state hash lookup (`readTargetState`), and bound decision API (`403` on self-approval or insufficient role, `409` on stale/expired/target-state-changed approvals). For an approval bound to its target's state, `decide` reads the target itself and approves only for the live state: a `currentTargetStateHash` the client sends must be that state's (else `409 APPROVAL_TARGET_STATE_CHANGED`, request untouched), and a live state that moved since the request marks it stale (`409`)
- `GET /operations` · `POST /operations/:opKey/reconcile` — external operation inspection and `UNKNOWN`/`PREPARED` reconciliation
- `POST /operations/sweep-unknown` — operator-only probe sweep of `UNKNOWN` operations (`operations@1` `sweepUnknown`, optional `{ "limit": n }`)
- `GET /audit` · `GET /audit/verify[?anchor=<seq>:<hash>]` · `GET /audit/anchor` — hash-chained audit ledger queries, chain verification, and pullable external anchors

### Diagnostics & Defect Registry
- `GET /diagnostics/runs` · `GET /diagnostics/runs/:id` · `GET /diagnostics/reports` — run summaries and grouped failure/refusal/defect reports (`?by=category|haltCode|tool|refusal|manifest|model|defect|capability_gap`)
- `POST /diagnostics/feedback` — actor-scoped run feedback recording
- `GET /diagnostics/sessions` · `GET /diagnostics/sessions/:id` — session listings and detailed session summaries
- `GET /diagnostics/defect-definitions` · `POST /diagnostics/defect-definitions` · `GET /diagnostics/defects` · `POST /diagnostics/defects` — defect taxonomy management and run defect tagging (`404 DEFECT_NOT_DEFINED` / `RUN_NOT_FOUND`)

### Evals & Live Sandbox Trials
- `GET /evals/suites` · `POST /evals/suites/:suite/configure` — list suites and configure `kind`, one-way `heldOut`, one-way `locked`, and `description` (`409 EVAL_SUITE_HELD_OUT_IMMUTABLE` / `EVAL_SUITE_LOCKED`)
- `GET /evals/suites/:suite/cases` · `POST /evals/capture` · `POST /evals/suites/:suite/run` · `GET /evals/runs/:id` — replay eval case listing, capture, execution, and run reports
- `GET /evals/suites/:suite/trial-cases` · `POST /evals/suites/:suite/trial-cases` · `POST /evals/suites/:suite/trial-runs` · `POST /evals/runs/:id/cancel` — live metered sandbox trial case listing and creation, trial run start, and cancellation

### Proposals & Releases
- `GET /proposals` · `GET /proposals/:id` · `POST /proposals/draft` · `POST /proposals/:id/reject` — inspect, draft, and reject versioned proposals (`agent_def`, `skill`, `rule_table`, `model_route`, `constraint_set`)
- `GET /proposals/route-defects[?limit=n]` — recurring tagged defects mapped to the target kind (and name) that owns each fix, or the operator action a tool gap needs
- `GET /releases` · `GET /releases/active` · `GET /releases/:id` · `POST /releases` · `POST /releases/:id/evaluate` · `POST /releases/:id/promote` · `POST /releases/rollback` · `POST /releases/:id/revoke` · `POST /releases/:id/canary` · `GET /releases/:name/canary` · `POST /releases/:name/canary/abort` — full release candidate, replay/async trial gate evaluation, promotion, rollback (body `name`, optional `toReleaseId` and `reason`), revocation, and canary lifecycle (start with optional `evalRunId`, `criteria`, `policy`; abort with a `reason`; `409 CANARY_NOT_ACTIVE` when there is none)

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
- `POST /budget/scopes/:scopeId` — set a scope's limits (`maxSteps`, `maxActions`, `maxTokens`, `maxCostUsd`, `maxDurationMs`); replaces all limits, so at least one is required and unknown fields are refused (`400 INVALID_BUDGET`)
- `POST /budget/attempts/reserve` · `POST /budget/attempts/:attemptId/settle` · `POST /budget/attempts/:attemptId/uncertain` · `POST /budget/attempts/:attemptId/release` — reserve, settle, park, or release one model attempt for a relay proxy running outside the worker process. A refused reservation is a `409` with a closed code (`TOKENS_RESERVED`, `BUDGET_TOKENS_EXCEEDED`, `BUDGET_COST_EXCEEDED`, `BUDGET_COST_UNPRICED`, `BUDGET_VELOCITY_EXCEEDED`, `BUDGET_SCOPE_NOT_FOUND`, `KILL_SWITCH_ACTIVE`, `FENCE_STALE`, `FENCE_UNVERIFIABLE`, else `BUDGET_RESERVATION_REFUSED`); `uncertain` on an attempt holding nothing is `404 ATTEMPT_NOT_FOUND`; `release` is idempotent (`released: false` when nothing was held)

### Planner & Delegation
- `GET /plans` · `POST /plans` · `GET /plans/:id` · `POST /plans/:id/revise` · `POST /plans/:id/status` — goal plans whose steps may carry operator-supplied `procedureInput`, with an optional `priority` (0..100) and `urgency` for every task the plan creates (a step's own override them); parallelism and subtask limits are planner kit config, not plan fields (`400 INVALID_PLAN`), and step prompts obey the task prompt cap
- `GET /delegations` · `POST /delegations/batches` · `GET /delegations/disputes` · `POST /delegations/disputes/:id/resolve` — fan-out batches (`403 STANDING_SEAL_REQUIRED` / `DELEGATION_DENIED` when the delegation guard refuses) and named-arbiter dispute resolution (`403 ARBITER_MISMATCH`)

### Versioned Targets
- `GET /agent-defs` · `POST /agent-defs` · `GET /skills` · `POST /skills` · `GET /rules` · `POST /rules` · `GET /model-routes` · `POST /model-routes` — register (optionally activate) and list versioned agent definitions, skills, rule tables, and model routes (`400 INVALID_SKILL` / `INVALID_RULE_TABLE` / `INVALID_MODEL_ROUTE`); reads are operator/approver, writes operator. While `releases@1` is loaded, a version goes live only through a release: `activate: true` here, and `POST /constraints` with it or `POST /constraints/activate`, answer `409 RELEASE_GATE_REQUIRED` before anything is recorded (the check `@neusym/operator` shares with the CLI)

### Reliability, Reviews, Reversibility, Sagas & A2A
- `GET /working-states/:scopeId` · `POST /working-states/:scopeId` — read and update external compaction-safe working state (`working-state@1`)
- `GET /convergence/:scopeId` · `POST /convergence/:scopeId/reset` — inspect or reset stage-aware convergence stagnation state (`convergence@1`)
- `GET /constraints` · `POST /constraints` · `POST /constraints/activate` — list, register, and activate (body `constraintSetVersionId`, optional `releaseId`) versioned deterministic constraint sets (`constraints@1`)
- `GET /reviews` · `POST /reviews` · `GET /reviews/:id` · `POST /reviews/:id/resolve` — list, initiate, inspect, and resolve context-isolated independent reviews (`review@1`)
- `GET /choices` · `GET /choices/:id` · `POST /choices/:id/answer` — list (`status`, `taskId`, `goalId`), inspect, and answer choice requests (`choices@1`) with the approval roles (`approver`, `operator`): the answer (`{ optionId, note? }`) is the principal's own (`403` for the actor that asked or one without an allowed role, `400` for an unknown option, `409` once settled)
- `GET /reversibility/policies` · `POST /reversibility/policies` — list and upsert 3-tier undo-price reversibility policies (`reversibility@1`)
- `GET /sagas` · `GET /sagas/:id` · `POST /sagas/:id/compensate` · `POST /sagas/resume-stalled` — inspect and trigger reverse-order compensation on durable sagas, and (operator-only, optional `{ "limit": n }`) take over `compensating` sagas whose lease expired (`saga@1` `resumeStalledCompensations`, Enterprise)
- `GET /.well-known/agent-card.json` · `POST /a2a/v1/rpc` — Bearer-authenticated A2A v1.0 Agent Card discovery (served without a token only when `exposePublicAgentCard: true`, as the card of the tenant `publicAgentCardTenantId` names, which it then requires) and JSON-RPC 2.0 endpoint (`message/send`, `tasks/get`, `tasks/cancel`; `a2a@1`, Enterprise)

### Admin
- `POST /admin/reload` — platform admin only (role `platform_admin`, permission `admin:reload` for scoped tokens) zero-downtime workspace reload. The host passes `reloadWorkspace` and `workspace` to `createOperatorServer`, typically both from `@neusym/loader`'s `KernelSupervisor`, which boots a shadow kernel from the current workspace files, swaps it in, and retires the old one (drains `workers@1`, closes it) once the work still running on it has ended. Each request and each worker loop tick leases the kernel that is current when it starts and runs on it to its end, so a reload never mixes two kernels in one request. Answers `{ reloaded, generation, level, kits }`; a failed shadow boot is `400 RELOAD_FAILED` and the previous generation keeps serving (the cause is not sent: `neusym-server` logs it, and an embedding host sees it in its own `reloadWorkspace`). The `neusym-server` binary runs its workspace under a `KernelSupervisor`, registers the webhook producers on every generation, and reloads on `SIGHUP` too; event streams and the `--watch` loop's queue wakeups move to the new kernel at the swap (`workspace.onSwap`), before the old one closes, however the reload was started. Server options (tokens, webhooks, queue roles) are read once at start

## Embedding a Worker Host (relay proxy pattern)

The `neusym-server` binary loads no host code. A host that meters commercial model APIs outside the sandbox embeds the server instead:

```ts
import { createOperatorServer, openServerWorkspace, runServerWorkerTick } from '@neusym/server';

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

Every response sets strict security headers (`Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`); only `GET /workspace?format=html` replaces the CSP with a page-specific one. Error bodies are `{ "error": "<CODE>", "message": "…" }` strictly validated against the closed `SERVER_ERROR_CODES` set (`src/error-codes.ts`, enforced by `test/route-policy.test.ts`).

**Tenant roles and the platform admin.** `client`, `approver` and `operator` act in the principal's own tenant. `platform_admin` is not a tenant role: the two routes that act on the whole process, `POST /workers/drain` and `POST /admin/reload`, need it, and a principal that holds it alone is refused every other route (`403 FORBIDDEN`), the client routes included. A static `tokens` entry names it in `roles`; an `identity@1` principal holds it when the driver says so (the OIDC roles claim, best mapped with `roleMap` from your platform team's group; local-token's `defaultRoles`). `neusym-server` gives it to `NEUSYM_PLATFORM_ADMIN_TOKEN`, or, while that is unset, to `NEUSYM_OPERATOR_TOKEN` (see the table below).

**Tenants met after boot.** Boot migrates and seeds only the seed tenants (`--seed-tenant`, `NEUSYM_SEED_TENANTS`, else `NEUSYM_TENANT_ID`). Seeds only add, so after seeding each of them `neusym-server` compares the store with the seed files (`openServerWorkspace`'s `seedDrift`, `compareDomainSeeds` from `@neusym/operator`) and logs one line when entries differ; `neusym seeds status` lists them and `neusym seeds apply`, a CLI command with no route, makes chosen ones match. A tenant the server meets later (an OIDC bearer's, a webhook source's) is onboarded before its first request on each kernel: its kits' data migrations, then the workspace's domain seeds (`onboardTenant` from `@neusym/operator`, with the seeds `domainSeeds(kernel)` hands it; `neusym-server` passes each generation's own). It runs once per kernel and tenant, so later requests wait for nothing, and a reload's new kernel onboards each tenant again. A request whose kernel is stopping gets `503 KERNEL_STOPPED` with `Retry-After: 1`.

**Fine-grained permissions.** A principal may carry `permissions` (a static `tokens` entry, or an `identity@1` principal). Without them, the route's roles alone decide. With them, the caller must pass the role check and also hold the route's permission: `requiredPermissions` from the policy entry (`admin:reload`), else `deriveRoutePermission` (`<domain>:read` for read routes whose id ends in `list`/`get`/`content`/`active`/`status`, otherwise `<domain>:<rest of the id>`, e.g. `approvals:decide`, `budget:kill_switch_set`, `plans:status` for setting a plan's status). `*` and `<domain>:*` match too; a miss is `403 INSUFFICIENT_PERMISSIONS`. Permissions never widen roles: a `client` token with `["*"]` still cannot reach operator routes.

**Webhooks across replicas.** Each server keeps the event ids it admitted for the replay window in memory, a first gate. The authority is `intake@1`: it records every admitted `(source, event id)` in the store, created with compare-and-set, and answers a repeat `deduplicated` (`409 WEBHOOK_REPLAY`) for good. So replicas sharing a store admit a delivery once between them, and a restart forgets none (`test/webhook-replicas.test.ts`).

**Rate limits behind a proxy.** Requests are counted per client address (`rateLimit`, 600 a minute by default), then per principal once authenticated. Behind a reverse proxy every request comes from the proxy, so list it in `trustedProxies` (`NEUSYM_TRUSTED_PROXIES`, addresses or CIDR ranges, comma-separated): from those peers only, `X-Forwarded-For` is read from the right and the first address that is not a trusted proxy is the client. From any other peer the header is ignored, so a client cannot pick its own bucket. Webhook deliveries count per source and client, and every source name no webhook is configured as shares one bucket per client, so made-up names mint no new buckets. The counts live in the process by default, each kind of bucket (address, principal, webhook) apart and bounded by `rateLimit.maxBuckets`: a bucket at its limit stays until its window ends, so crowding the memory with new clients does not reset it; a host running replicas can pass `rateLimiter`, a `ServerRateLimiter` backed by a store they share, so the limit holds across them (a limiter that throws lets the request through and is reported to `onInternalError`). `neusym-server` itself passes none, so with several replicas each keeps its own counts and a client spread across them gets up to that many times the limit: set the shared limit at the ingress or proxy in front.

An unexpected error is never echoed: the client gets `500 INTERNAL_ERROR`, and the error itself goes to `createOperatorServer`'s `onInternalError(err, { method, path, requestId, traceId })`. `traceId` is the trace the request's contexts share (one per request, minted by the kernel at its first context), which its events (`GET /events?traceId=`) and exported spans carry too; `onRequestFinished` reports every request once it ends (`method`, `path` without the query, `route`, `status`, `durationMs`, `requestId`, and `traceId`, `tenantId`, `aborted` when known), for an access log. Every response carries `X-Request-Id`: the caller's own when it sends a well-formed one (up to 128 of `A-Z a-z 0-9 . _ : -`), else one the server makes, so a client or proxy can find its request in the logs. `neusym-server` writes those errors to stderr with their stack, together with failed `--watch` worker ticks (`workerLoop.onError`), failed automatic event deliveries (`openServerWorkspace`'s `onDeliveryIssue`), readiness changes, reloads, and a start that fails (a bad setting or a workspace that does not boot; in text its message alone): as timestamped text lines, or with `NEUSYM_LOG_FORMAT=json` one JSON object per line (`time`, `level`, `msg`, fields such as `requestId`, `traceId` and `tenantId`, and `err` with `name`, `message`, `code`, `stack`). With `NEUSYM_ACCESS_LOG=1` it also writes a `request` line for every request, on stdout.

| Code | Status | Typical Cause |
|---|---|---|
| `INVALID_URL` / `INVALID_CURSOR` | 400 | Malformed path/query limits or invalid SSE cursor (must be 1–15 digits) |
| `RELOAD_FAILED` | 400 | `POST /admin/reload` shadow boot failed; the previous generation keeps serving |
| `UNAUTHORIZED` | 401 | Missing or invalid `Authorization: Bearer` token |
| `FORBIDDEN` / `INSUFFICIENT_PERMISSIONS` / `SELF_APPROVAL_FORBIDDEN` | 403 | Insufficient role (`operator` / `approver` / `platform_admin`), scoped token lacking the route permission, self-approval, or client accessing another actor's task/session |
| `TASK_NOT_FOUND` / `ARTIFACT_NOT_FOUND` / `GOAL_NOT_FOUND` / `BUDGET_SCOPE_NOT_FOUND` / `ATTEMPT_NOT_FOUND` / `PLAN_NOT_FOUND` / `GRANT_NOT_FOUND` / `DEFECT_NOT_DEFINED` / `RUN_NOT_FOUND` | 404 | Target resource or ledger does not exist in caller's tenant |
| `EVAL_SUITE_HELD_OUT_IMMUTABLE` / `EVAL_SUITE_LOCKED` / stale approval | 409 | Conflict with immutable suite lock, stale goal revision, or changed target state |
| `ARTIFACT_TOO_LARGE` | 413 | Artifact exceeds `maxArtifactResponseBytes` (default 1 MiB), rejected before reading blob |
| `RATE_LIMITED` / `STREAM_LIMIT_REACHED` | 429 | Per-IP/principal rate limit or SSE connection limit (`64` global / `8` per tenant) exceeded |
| `INTERNAL_ERROR` | 500 | Unmapped internal error (raw message never echoed) |
| `RELOAD_NOT_CONFIGURED` | 501 | `POST /admin/reload` on a server created without `reloadWorkspace` |
| `PORT_UNAVAILABLE` / `SERVER_OVERLOADED` / `IDENTITY_PROVIDER_UNAVAILABLE` / `KERNEL_STOPPED` | 503 | Required kit port unloaded, concurrency cap reached, `identity@1` provider unreachable, or the request's kernel stopping while it onboarded the tenant |

`GET /artifacts/:id/content` answers `text/plain; charset=utf-8` for text, `application/json` for JSON, and `application/octet-stream` otherwise, always as an attachment. Content decoding as UTF-8 is always redacted via warmed `secrets@1`.

## Event Stream (`GET /events/stream`)

- **Frames:** `id: <seq>`, `event: <type>`, `data: <json>` carrying the envelope plus only scalar fields listed in `EVENT_STREAM_FIELDS`. Starts at tail when no cursor is supplied; resumes via `Last-Event-ID` or `?afterSeq=`. Streams cap at `maxEventStreamSeconds` (900) so clients reconnect and re-authenticate.
- **Push, not polling:** A stream reads its tenant's log as soon as the kernel says it changed (`watchEvents`: a commit in this process, or, on the Postgres bus, one another replica made). A fallback read every `eventStreamPollMs` (15 s) catches anything no hint named; a full page of 200 events is followed by the next read at once.
- **Global `seq`:** One monotonic counter numbers events across the store while queries filter strictly to the caller's tenant. Treat `seq` as an opaque increasing resume cursor—do not infer loss from gaps.
- **Browser Clients & BFF Pattern:** The server reads tokens exclusively from `Authorization: Bearer` (never cookies or query strings), sends **no CORS headers**, and exposes **no `OPTIONS` route**. Browser applications should read streams via `fetch()` from the same origin or through a Backend-for-Frontend (BFF) / reverse proxy that manages OIDC session cookies and relays `Authorization` + `Last-Event-ID`. The terminal UI (`@neusym/tui`) needs none of this: it is not a browser and sends the token only as `Authorization: Bearer`.

## Source Layout

`src/server.ts` builds the server: the kernel each request leases, the request pipeline (route match, rate limits, authentication, role and permission checks, tenant onboarding), and the route table, which holds one handler for every route of the closed policy table (`src/route-policy.ts`; a route without one fails the build). The handlers live in route modules by domain: `src/routes/tasks.ts` (tasks, cockpit views, goals, plans, delegations), `governance.ts` (approvals, grants, scopes, budgets, reversibility, reviews), `knowledge.ts` (artifacts, memory, blackboard, working state, convergence, diagnostics), `releases.ts` (versioned definitions, releases, evals, proposals), `events.ts` (the event stream, ingestion, event routes, A2A) and `admin.ts` (workers, operations, audit, sagas, retention, reload), each made from what `src/routes/scope.ts` shares. `src/middleware.ts` holds authentication, sessions and contexts, `src/webhooks.ts` the webhook receiver, `src/worker-loop.ts` the `--watch` loop, `src/http.ts` errors and responses, `src/error-codes.ts` the closed set of error codes, `src/event-stream-fields.ts` what the event stream forwards of each event, and `src/options.ts` the option types.

## Environment Variables

`neusym-server <workspace-dir>` looks up the packages a workspace names (kits, drivers, profiles, packs) from the workspace folder, then from its own package folder: `apps/server` in a checkout, `node_modules/@neusym/server` when installed, so it finds them hoisted in a project's `node_modules` or nested under a global install.

| Variable | Effect |
|---|---|
| `NEUSYM_OPERATOR_TOKEN` | Registers a static bearer token (actor `operator`, roles `operator`, `approver`, `client`, no `permissions`), which also holds `platform_admin` (worker drain and workspace reload) while `NEUSYM_PLATFORM_ADMIN_TOKEN` is unset, as a server for one tenant wants. Required unless the workspace profile binds an `identity@1` driver. |
| `NEUSYM_PLATFORM_ADMIN_TOKEN` | Registers a static bearer token for actor `platform-admin` with role `platform_admin` alone: `POST /workers/drain` and `POST /admin/reload`, and no tenant route. Set it when several tenants share the server: the operator token then stays in its tenant and cannot drain or reload what the others run on. Must differ from `NEUSYM_OPERATOR_TOKEN`. |
| `LOCAL_API_TOKEN` | Token accepted by `@neusym/driver-identity-local-token`; with that driver, `neusym-server` refuses to start unless this or `NEUSYM_OPERATOR_TOKEN` is set. |
| `NEUSYM_TENANT_ID` | Tenant of the registered operator token and default webhook tenant (default `default`); also default vetting tenant. |
| `NEUSYM_SEED_TENANTS` | Comma-separated tenants (added to repeatable `--seed-tenant`) that receive declarative domain seeds and boot-time kit data migrations, and that the `--watch` worker loop sweeps from the start. |
| `NEUSYM_PACKAGE_LOCK` | Path to `neusym.lock.json` verified before importing kits, drivers, contracts, connectors, or domain files. |
| `NEUSYM_TRUSTED_PUBKEYS` | Trusted Ed25519 public keys (`<keyId>=<key>;...` or a JSON object). When set, boot requires a lock signed by one of them (`PACKAGE_UNTRUSTED` / `SIGNATURE_INVALID`). |
| `NEUSYM_SUPPLY_CHAIN_REGISTRY` | Registry name passed to `supply-chain@1.checkInstall` for pack connectors. |
| `NEUSYM_SUPPLY_CHAIN_TENANT_ID` | Tenant whose vetting records `checkInstall` reads (default `NEUSYM_TENANT_ID`, then `default`); also the boot-migration tenant when no seed tenants are given. |
| `NEUSYM_WEBHOOKS_JSON` | Inline webhook source config when `--webhooks <file>` is not supplied. |
| `NEUSYM_METRICS_TOKEN` | Turns on `GET /metrics` for scrapers sending `Authorization: Bearer <this token>`. |
| `NEUSYM_TLS_CERT_FILE` / `NEUSYM_TLS_KEY_FILE` | PEM certificate chain and key: the server speaks HTTPS itself (TLS 1.2 and up) and reads both files again on `SIGHUP`, so a renewed certificate is served without a restart. Set both or neither; without them, terminate TLS in a proxy or sidecar in front. |
| `NEUSYM_LOG_FORMAT` | `json` writes one JSON object per log line instead of text. |
| `NEUSYM_ACCESS_LOG` | `1` (or `true`, `on`, `yes`) writes an access log line per request (`onRequestFinished`): method, path, status, route, duration, request id, trace id, tenant. Off by default. |
| `NEUSYM_QUEUE_PRUNE_AFTER_DAYS` | With `--watch`: closed queue jobs (`done`, `dead`) older than this many days (a positive number, fractions allowed) are deleted once an hour (`workerLoop.pruneCompleted`). Unset: kept. |
| `NEUSYM_SYNC_RUN_WAIT_MS` | How long `POST /tasks` with `run: true` and `POST /tasks/:id/run` wait for the run before answering `202` with the run still going (`syncRunWaitMs`; whole milliseconds, default `30000`, `0` answers at once). |
| `NEUSYM_TRUSTED_PROXIES` | Comma-separated proxy addresses or CIDR ranges whose `X-Forwarded-For` names the client for rate limits (`trustedProxies`). |

Programmatic options on `openServerWorkspace(dir, options)` take precedence over environment variables.

## Boundaries

- License: `Apache-2.0`
- Per `scripts/boundaries/rules.json`, `@neusym/server` imports only `core/*` (`@neusym/sdk`, `@neusym/kernel`, `@neusym/loader`, `@neusym/operator`), declared `@neusym/contract-*` packages, and allowed Node built-ins—never kit or driver implementation packages.
