# Self-Host Deployment, HTTP/SSE Control Plane & CLI Operations

This guide covers running Neusym in production — from single-node `local` SQLite deployments (Apache-2.0) to multi-process, high-availability VPC deployments (`self-host`, Enterprise Edition), operating `@neusym/server`'s **closed-policy routes**, embedding a Host Commercial API Relay Proxy, and maintaining forensic auditability.

---

## 1. Deployment Profiles: `test` → `local` → `self-host`

| Port | `test` (`@neusym/profiles`, OSS) | `local` (`@neusym/profiles`, OSS) | `self-host` (`@neusym/profiles-ee`, Enterprise) |
|---|---|---|---|
| `store@1` | `store-memory` | `store-sqlite` (WAL + `FULL`) | `store-postgres` (visibility-safe `seq`, advisory locks) |
| `bus@1` | `bus-inproc` | `bus-inproc` | `bus-postgres` (`LISTEN/NOTIFY`, tenant leases) |
| `queue@1` | `queue-memory` | `queue-sqlite` | `queue-postgres` (`FOR UPDATE SKIP LOCKED`) |
| `search-index@1` | `search-index-memory` | `search-index-local-fts` (BM25 SQLite) | `search-index-postgres` (`tsvector` + scope filter) |
| `blobs@1` | `blobs-memory` | `blobs-fs` | `blobs-s3` (S3 / MinIO / R2) |
| `vault@1` | `vault-env` | `vault-env` | `vault-openbao` (OpenBao / Vault dynamic leases) |
| `identity@1` | `identity-local-token` | `identity-local-token` | `identity-oidc` (OIDC / JWKS SSO) |
| `telemetry@1` | `telemetry-memory` | `telemetry-jsonl` | `telemetry-otel-genai` (OTLP GenAI exporter) |
| `notifier@1` | `notifier-cli` | `notifier-cli` | `notifier-webhook` (HMAC-signed webhooks) |
| `runner@1` | `runner-process` | `runner-docker` (`--network none`) | `runner-docker` or `runner-firecracker` (microVM, EE) |
| `model@1` | `model-scripted` | `model-openai-compat` | `model-openai-compat` / `model-ai-sdk` |

On-demand ports (`embedding@1`, `cli-harness@1`, `mcp-transport@1`, `a2a-transport@1`) bind only when required by loaded kits or `bindingOverrides`.

---

## 2. Production Multi-Workspace VPC & BFF Architecture

```mermaid
flowchart TB
    BROWSER["Operator Browser / Web UI"] -->|"Same-origin OIDC PKCE Session Cookie"| BFF["Reverse Proxy / BFF<br/>Injects Authorization: Bearer<br/>Relays GET /events/stream via fetch() + Last-Event-ID"]
    WEBHOOKS["External Systems<br/>(ERP · CRM · Ticketing)"] -->|"POST /webhooks/:source<br/>HMAC-SHA256 + Timestamp + Replay ID"| SRV["@neusym/server (CORS-Free)<br/>Closed-Policy HTTP/SSE Routes<br/>identity-oidc RBAC (client · approver · operator)"]

    BFF -->|"HTTPS + Bearer JWT"| SRV

    subgraph WORKSPACES["Isolated Authority Workspaces Sharing One PostgreSQL DB"]
        W_DRAFT["Builder / Eval Workers (level: draft)<br/>workerRole: builder, eval<br/>runner-docker / runner-firecracker (offline)"]
        W_COMMIT["Release / Commit Workers (level: commit)<br/>workerRole: committer · procedure-executor (0-LLM)<br/>operation-journal · bound approvals · audit-ledger"]
    end

    RELAY["Host Commercial API Relay Proxy<br/>Per-session Unix Socket (relaySocketProvider)<br/>Injects API Keys on Host · /budget/attempts/*"]

    subgraph INFRA["Self-Host VPC Infrastructure (@neusym/profiles-ee)"]
        PG[("PostgreSQL 16+<br/>store · bus · queue · index")]
        S3[("S3 / MinIO<br/>blobs-s3")]
        VAULT["OpenBao / Vault<br/>vault-openbao"]
        OTEL["OTel Collector<br/>telemetry-otel-genai"]
        OIDC["OIDC Provider<br/>identity-oidc"]
    end

    SRV --> PG & S3 & VAULT & OTEL & OIDC
    W_DRAFT <-->|"Unix Socket / vsock"| RELAY
    RELAY -->|"Metered reservations"| SRV
    W_DRAFT & W_COMMIT --> PG & S3 & VAULT & OTEL
```

### Reference Local Self-Host Stack
When using the Enterprise `self-host` profile locally, start the companion stack (`PostgreSQL`, `MinIO`, `OpenBao`, `Dex OIDC`, `OTel Collector`) with the compose file that ships with the Enterprise Edition:

```bash
docker compose -f profiles-ee/docker-compose.self-host.yml up -d
```

---

## 3. `@neusym/server` Control Plane (Closed-Policy Routes)

Every HTTP request matches an entry in [apps/server/src/route-policy.ts](../../apps/server/src/route-policy.ts) before any handler runs. Responses always attach strict security headers (`Content-Security-Policy`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`), map errors strictly through `SERVER_ERROR_CODES`, and **never** serve CORS headers or `OPTIONS` routes (browser apps connect through a same-origin BFF injecting `Authorization: Bearer`).

### Route Groups & RBAC Summary

| Domain | Endpoints | Allowed Roles |
|---|---|---|
| **Health & Webhooks** | `GET /health` · `POST /webhooks/:source` (HMAC-SHA256 + replay check) | Public / Webhook HMAC |
| **Tasks & Workers** | `GET/POST /tasks`, `GET /tasks/:id`, `POST /tasks/:id/{run,cancel}` · `POST /workers/run-pending`, `GET /workers/queues` | Client (own tasks) / Operator |
| **Workspace, Waiting & Live SSE** | `GET /waiting`, `GET /workspace`, `GET /workspace/runs/:id`, `GET /workspace/tasks/:id/tree`, `GET /events/stream` | Approver / Operator *(own tree: Client)* |
| **Intake & Event Routing** | `POST /events/ingest` · `GET/POST /event-routes`, `POST /event-routes/:id/remove`, `GET /event-routes/decisions` | Approver (read) / Operator |
| **Approvals, Operations & Audit** | `GET /approvals[/:id][/target-state]`, `POST /approvals/:id/decide` · `GET /operations`, `POST /operations/:opKey/reconcile` · `GET /audit[/verify\|/anchor]` | Approver / Operator |
| **Grants, Seals & Actor Scopes** | `GET/POST /grants`, `POST /grants/:id/revoke`, `POST /grants/standing-seals[/:id/revoke]` · `GET/POST /scopes`, `POST /scopes/:id/revoke` | Operator *(grants read: Approver)* |
| **Budget & External Relay** | `GET/POST /budget/kill-switch`, `GET/POST /budget/scopes/:scopeId`, `POST /budget/attempts/{reserve,:attemptId/settle,:attemptId/uncertain,:attemptId/release}` | Operator *(read: Approver)* |
| **Goals, Plans, Delegations & Artifacts** | `GET/POST /goals[/:id]` · `GET/POST /plans[/:id][/{revise,status}]` · `GET /delegations`, `POST /delegations/batches`, `GET/POST /delegations/disputes[/:id/resolve]` · `GET /artifacts[/:id][/content]` | Approver / Operator |
| **Blackboard & Reliability** | `GET /blackboard/{leases,contracts,notes}` · `GET/POST /working-states/:scopeId` · `GET /convergence/:scopeId`, `POST /convergence/:scopeId/reset` · `GET/POST /constraints`, `POST /constraints/:name/activate` | Approver / Operator |
| **Reviews & Reversibility** | `GET/POST /reviews`, `GET /reviews/:id`, `POST /reviews/:id/resolve` · `GET/POST /reversibility/policies` | Approver / Operator |
| **Diagnostics & Defects** | `GET /diagnostics/{runs,runs/:id,reports,sessions,sessions/:id,defect-definitions,defects}`, `POST /diagnostics/{feedback,defect-definitions,defects}` | Approver / Operator *(own feedback: Client)* |
| **Evals & Live Trials** | `GET /evals/suites`, `POST /evals/suites/:suite/configure`, `GET /evals/suites/:suite/{cases,trial-cases}`, `POST /evals/{capture,suites/:suite/run,suites/:suite/trial-cases,suites/:suite/trial-runs,runs/:id/cancel}`, `GET /evals/runs/:id` | Operator only *(protects held-out suites)* |
| **Versioned Targets, Proposals & Releases** | `GET/POST /{agent-defs,skills,rules,model-routes}` · `GET /proposals[/:id]`, `POST /proposals/{draft,:id/reject}` · `GET /releases[/active\|/:id]`, `POST /releases`, `POST /releases/{rollback,:id/evaluate,:id/promote,:id/rollback,:id/revoke}` | Approver / Operator |
| **Memory, Sagas, A2A & Retention** | `GET /memory/claims[/:id]`, `POST /memory/claims/:id/{verify,invalidate}` · `GET /sagas[/:id]`, `POST /sagas/:id/compensate` · `GET /.well-known/agent-card.json`, `POST /a2a/v1/rpc` · `POST /retention/prune` | Approver / Operator |

### Consuming Live Events Over SSE (`GET /events/stream`)
Events stream as standard SSE frames (`id: <seq>`, `event: <type>`, `data: <json>`) filtered strictly through `EVENT_STREAM_FIELDS`. Because `seq` is monotonic store-wide while filtered to the caller's tenant, treat `seq` as an opaque resume cursor (`Last-Event-ID` or `?afterSeq=`):

```bash
curl -N \
  -H "Authorization: Bearer $NEUSYM_OPERATOR_TOKEN" \
  -H "Last-Event-ID: 142" \
  "http://127.0.0.1:8787/events/stream"
```

---

## 4. Embedding a Zero-Secret Host Relay Proxy (`cli-executor`)

When running external CLI harnesses inside offline Docker or Firecracker sessions (`cli-executor` with `billingMode: "external-proxy"`), **never mount commercial LLM API keys inside the container**. Instead, embed `@neusym/server` with a per-session Unix socket relay:

```ts
import { createOperatorServer, openServerWorkspace, runServerWorkerTick } from '@neusym/server';

const ws = await openServerWorkspace('./builder-workspace', {
  packageLockPath: './builder-workspace/neusym.lock.json',
  runtimeOverrides: {
    runner: {
      // Allocate one host-side Unix socket per sandbox session.
      // Bind (tenantId, runId, taskId, claimEpoch, budgetScopeId, traceId) strictly
      // from `ctx` — strip and overwrite any container-supplied x-neusym-* headers!
      relaySocketProvider: async (ctx) => startPerSessionRelaySocket(ctx),
      onSessionClosed: async ({ sessionId }) => stopPerSessionRelaySocket(sessionId),
    },
  },
});

const server = createOperatorServer({
  kernel: ws.kernel,
  onInternalError: (err, req) => console.error(`[server] ${req.method} ${req.path}`, err),
});
await server.listen({ host: '127.0.0.1', port: 8787 });

// Periodic worker tick (or pass --watch to neusym-server)
await runServerWorkerTick(ws.kernel);
```

Before forwarding an upstream LLM request, the Host Relay Proxy reserves spend via `POST /budget/attempts/reserve`, injects the commercial API key on the host, and settles via `POST /budget/attempts/:attemptId/settle` (or `uncertain` / `release` on failure). Crashed proxies expire `active` holds automatically into `uncertain` without leaking budget.

---

## 5. Day-2 Operator Playbook (`neusym` CLI)

```bash
# 1. Inspect everything currently waiting on a human (approvals, UNKNOWN ops, dead letters)
neusym waiting ./ws

# 2. Approve a bound commit action after verifying live target state
neusym approve ./ws <approvalId> --as approver-2 --reason "Verified invoice match"

# 3. Reconcile an ambiguous external timeout after checking the target system
neusym reconcile ./ws <opKey> confirmed --as ops-1 --note "Confirmed receipt #88412"

# 4. Pull a tamper-evident SHA-256 audit anchor to an external witness and verify anytime
neusym audit anchor ./ws
neusym audit verify ./ws --anchor 420:8f3c...

# 5. Emergency tenant kill switch (immediately blocks new model calls & writes; reads continue)
neusym kill-switch on ./ws --as ops-1 --reason "Upstream ERP incident"
neusym kill-switch off ./ws --as ops-1 --reason "Incident resolved"

# 6. Prune old operational records per tenant (preserves run summaries & audit-ledger)
neusym retention prune ./ws --days 30 --target tasks --target feedback --target evals --target events
```
