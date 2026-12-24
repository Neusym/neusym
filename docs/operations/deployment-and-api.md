# Deployment and Operations

This page covers running Neusym beyond a first try: the backends each profile uses, self-hosting on shared infrastructure, serving an environment over HTTP, and the commands an operator uses every day. If you have not built an environment yet, start with [Build an Environment](../guides/build-an-environment.md).

> In a checkout of this repository, `neusym` is `node apps/cli/dist/src/index.js` and `neusym-server` is `node apps/server/dist/src/index.js` (run `npm run build` first). In your own project they are `npx neusym` and `npx neusym-server`, once `@neusym/cli` and `@neusym/server` are installed; the packages are not on npm yet, and `npm run pack:oss` writes installable tarballs.

## Profiles and drivers

Kits ask for named interfaces called ports: `store@1` keeps state and events, `queue@1` holds work, `model@1` answers. A profile picks the driver behind each port, so the same kits run on other backends when you change `profile:` in `workspace.yaml`.

| Port | `test` | `local` | `self-host` (Enterprise) |
|---|---|---|---|
| `store@1`: state and event log | `store-memory` | `store-sqlite` | `store-postgres` |
| `bus@1`: event delivery | `bus-inproc` | `bus-inproc` | `bus-postgres` |
| `queue@1`: work for workers | `queue-memory` | `queue-sqlite` | `queue-postgres` |
| `search-index@1` | `search-index-memory` | `search-index-local-fts` | `search-index-postgres` |
| `blobs@1`: files | `blobs-memory` | `blobs-fs` | `blobs-s3` |
| `vault@1`: secrets | `vault-env` | `vault-env` | `vault-openbao` |
| `identity@1`: server sign-in | `identity-local-token` | `identity-local-token` | `identity-oidc` |
| `telemetry@1`: traces | `telemetry-memory` | `telemetry-jsonl` | `telemetry-otel-genai` |
| `notifier@1`: tells people something waits | `notifier-cli` | `notifier-file` | `notifier-webhook` |
| `runner@1`: runs commands | `runner-process` (tests only) | `runner-docker`, no network | `runner-docker`, no network |
| `model@1` | `model-scripted` | `model-openai-compat` | `model-openai-compat` |

`test` keeps everything in memory and adds scripted `cli-harness@1`, `mcp-transport@1` and `a2a-transport@1` drivers, so tests need no network. `local` is for one machine: state, files, the search index, traces and notices go under `.neusym/` in the environment folder, the model is any OpenAI-compatible endpoint (default `http://127.0.0.1:11434/v1`), and the optional secrets `MODEL_API_KEY`, `LOCAL_API_TOKEN` and `WEBHOOK_SECRET` are environment variables. In `self-host`, every driver but `runner-docker` and `model-openai-compat` is Enterprise. A driver loads only when the level, a kit or another driver needs its port; `neusym plan` lists them.

To change one port, add `bindingOverrides`. If you keep the profile's driver, your `config` and `secrets` are merged into the profile's, key by key; if you name another driver, the profile's binding for that port is dropped. You can also bind a port the profile leaves out, or set `profile:` to your own file (`./my.profile.json`).

```yaml
profile: local
bindingOverrides:
  model:
    config: { baseUrl: "https://api.openai.com/v1", defaultModel: "gpt-4o-mini" }
```

`neusym plan` checks each binding against its driver's config schema, so a typo fails before anything runs: `Invalid config for driver "model-openai-compat" (model): profile.bindings.model.config.baseURL: unknown config key.`

## Self-hosting

`self-host` comes from `@neusym/profiles-ee` (Enterprise, in `profiles-ee/`). It keeps state, events, the queue and search in one Postgres database, files in S3-compatible storage and secrets in OpenBao or Vault. People sign in through your OIDC provider, traces go to an OpenTelemetry collector, and notices go out as signed webhooks.

The vault driver signs in to OpenBao with AppRole: role id `neusym` (in the profile) and the secret id from `OPENBAO_SECRET_ID`, the only secret the process environment holds. In Kubernetes, `authMode: kubernetes` signs in with the pod's service account instead and needs no secret at all. The other secrets are read from OpenBao: `DATABASE_URL`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `MODEL_API_KEY`, `NOTIFIER_SECRET` and, optionally, `OIDC_CLIENT_SECRET`. By default each is the `value` field at a path with its own name in the KV v2 mount `secret` (see the OpenBao driver for other layouts). A missing secret stops the boot: with AppRole and no `OPENBAO_SECRET_ID`, `vault-openbao with authMode "approle" requires config.roleId and the "secretId" bootstrap secret.`; a required secret missing from OpenBao stops it with `Secret "DATABASE_URL" not found in OpenBao.`

Every address in the profile is an HTTPS name under `.internal`: `vault.internal`, `sso.internal` (OIDC issuer), `s3.internal` (S3-compatible storage, path-style, region `us-east-1`), `otel.internal` (OTLP/HTTP), `llm.internal` (the model) and `hooks.internal` (the notifier). The compose stack below serves the first four under those names. Elsewhere, point each at your service with `bindingOverrides`; for AWS S3, set `blobs.config.endpoint` to your region's endpoint and `pathStyle: false`.

The secrets are leased for 300 seconds and kept alive while the process runs: at 70% of a lease the loader renews it (a dynamic credential keeps its value) or, for a KV secret, reads it again. A value that changed (a rotated key, or a dynamic credential issued again) is handed to the driver, and none of the self-host drivers needs a restart for it. The Postgres store opens connections with the new database URL and closes the old ones once the work on them has finished, for the queue, bus and search index too. The S3 blobs driver, the model and the notifier use the new key from their next request. The OIDC driver verifies with the new client and webhook secrets, and still accepts the old ones for `secretGraceSeconds` (default 300; set 0 when rotating after a leak). A value a driver refuses (an empty key, a database URL that does not connect), or a new value for a driver that cannot take one, is reported as a process warning, and the driver keeps the old value until it stops working.

### Try it on one machine

`profiles-ee/docker-compose.self-host.yml` runs `neusym-server` (built from `deploy/self-host/Containerfile`) with Postgres 16, MinIO with an Object Lock bucket, OpenBao in server mode (unsealed, filled with the secrets and an AppRole for the server by an init step), Dex for OIDC, an OpenTelemetry collector, and Caddy serving them all under the profile's `.internal` names with a local CA the server trusts. The profile opens there unchanged; only the model endpoint (`llm`) and the notifier's receiver are yours to add.

```bash
docker compose -f profiles-ee/docker-compose.self-host.yml up -d --build
curl -s http://127.0.0.1:3000/readyz
```

Its passwords, tokens and OpenBao unseal key are development values. `deploy/self-host/README.md` lists each service, how to sign in, and what to change before sharing it.

### Kubernetes

`deploy/helm/neusym` runs the same image as a Deployment: non-root with a read-only root filesystem, liveness on `/livez` and readiness on `/readyz`, the environment as a ConfigMap, OpenBao sign-in with the pod's service account, and `neusym db migrate` as a pre-upgrade job. Ingress, autoscaling, a disruption budget and External Secrets are options.

Each server also brings the schemas up to date as it starts. To do it once before a new version rolls out, run `neusym db migrate <dir>` with the same environment the server gets (the Helm chart runs it as a pre-upgrade job).

### More than one process

`local` is built for one machine; `self-host` for processes on several hosts that share one database. Run one environment in several processes (`neusym-server --watch` or `neusym work --watch` in each): the Postgres queue gives each job to one worker, and the Postgres bus delivers events across processes. Several environments can share the database too, each in its own process: for example `draft` workers that build and a `commit` environment that applies the result, with work split by worker role (`allowedRoles` in `worker-pool`, `workerRole` on a task; see [Coordination and Events](../concepts/coordination-and-events.md)).

### Several workspaces as one environment

A workspace has one kind of executor, so an environment with model-free steps, agents that only read and agents that write is several workspaces on one store. An environment file names them, and `neusym env` plans, locks, starts and stops them as one ([schemas/environment.schema.json](../../schemas/environment.schema.json)):

```json
{
  "name": "my-env",
  "runDir": ".neusym-env",
  "sharedRoles": [],
  "members": [
    { "id": "control", "workspace": "./control", "run": "server", "envFile": "./control.env", "args": ["--port", "3200"] },
    { "id": "writers", "workspace": "./writers", "run": "worker", "envFile": "./writers.env" },
    { "id": "checks", "workspace": "./checks", "run": "worker", "launcher": ["sudo", "-u", "checker"] }
  ]
}
```

- `neusym env plan <file>` plans every member, then checks that they make one environment: every member binds the same store, bus and queue (by driver, config with paths resolved, and a digest of each credential its env file gives it); at most one member is the server; each worker role in a pool's `allowedRoles` is served by exactly one member, unless `sharedRoles` lists it; the reviewer role of every `independent-review` is served by some member's pool; no two members seed the same kind and id with different content; when a member loads release-manager, every member that runs agents by definition loads a `releases@1` provider too (a run resolves its agent's name through its own workspace, so a canary never takes a task in a member without one); and the eval trials' role is served by a member at `draft` or below (a trial refuses to run above `draft`). It exits 1 on a problem and never prints a value, a credential or a connection string.
- `neusym env lock <file> [--write]` locks every member (`neusym.lock.json` in each with `--write`).
- `neusym env up <file>` refuses an environment that does not plan, then starts each member that is not running as its own process, the server first (once it answers, over TLS when its env file sets `NEUSYM_TLS_CERT_FILE`), with its env file, a pid file and a log in the run folder (owner-only). One `up` or `down` runs at a time per run folder; another is refused until it is done. A member's `launcher` is a command prefix taken only from the file, for example to run it as another OS user. `neusym env down <file>` stops them in reverse order; `neusym env status <file>` shows each member, its pid, how long it has run, and whether the server answers. `up` does not restart a member that dies: that is the job of the OS service manager. The pid file also records when the process started, so a file left by a reboot or a crash never leads `down` to a process that only has the same number now. A member this user may not signal (one a `launcher` started as another user) is reported as still running, keeps its pid file, and `down` exits 1.

## The HTTP server

`neusym-server` (`@neusym/server`) serves one environment over HTTP and Server-Sent Events:

```bash
export NEUSYM_OPERATOR_TOKEN=dev-operator-token
neusym-server ./my-env --watch --webhooks webhooks.json
```

```text
neusym-server listening on http://127.0.0.1:3000 (level: review)
```

`--host` and `--port` default to `127.0.0.1` and `3000`; the server speaks plain HTTP unless `NEUSYM_TLS_CERT_FILE` and `NEUSYM_TLS_KEY_FILE` name a certificate and key, so off loopback either set those or put a TLS-terminating proxy in front. `--watch` runs a work loop: it fires due timers, runs queued tasks (with `worker-pool`) and sweeps `UNKNOWN` writes whose tool can check its own outcome. `--worker-interval-ms` is the loop's longest idle pause (default 2000), `NEUSYM_QUEUE_PRUNE_AFTER_DAYS` lets it delete closed queue jobs older than that many days, and `--seed-tenant <id>` (repeatable) names the tenants that get the packs' seed data (default: `NEUSYM_TENANT_ID`); at start the server logs one line for each of them whose store holds other seeds than the files declare. The [server README](../../apps/server/README.md) lists every route and environment variable.

### Sign-in and roles

Every route except the probes (`GET /livez`, `/readyz`, `/health`), `GET /metrics` (its own scrape token, `NEUSYM_METRICS_TOKEN`) and `POST /webhooks/:source` needs `Authorization: Bearer <token>`. `NEUSYM_OPERATOR_TOKEN` is a static token for actor `operator` in tenant `NEUSYM_TENANT_ID` (default `default`), with all three roles. Other tokens go to the `identity@1` driver. `identity-local-token` (`test`, `local`) accepts `LOCAL_API_TOKEN`, with all three roles by default; with it, the server will not start unless `LOCAL_API_TOKEN` or `NEUSYM_OPERATOR_TOKEN` is set. `identity-oidc` (Enterprise) checks a JWT against your provider's published keys and reads the tenant from `tenant_id`, the person from `sub` and the roles from `roles`, which `roleMap` can rename (OIDC driver).

A `client` starts work and sees its own tasks, an `approver` decides approvals and reads most records, and an `operator` can do everything in its tenant. Two routes act on the whole process, every tenant's work: `POST /workers/drain` and `POST /admin/reload`. They need a fourth role, `platform_admin`, which reaches nothing else. On a server for one tenant, `NEUSYM_OPERATOR_TOKEN` holds it too. When several tenants share a server, set `NEUSYM_PLATFORM_ADMIN_TOKEN` as well: that token alone then drains and reloads, and the operator token stays in its tenant. Through `identity-oidc`, map your platform team's group to `platform_admin` with `roleMap`. [`route-policy.ts`](../../apps/server/src/route-policy.ts) gives each route its roles. A request that matches no route gets `404`, and a route whose kit is not loaded answers `503 PORT_UNAVAILABLE`. A token may also carry `permissions` such as `approvals:decide`, which only narrow its roles.

| Routes | For | Roles |
|---|---|---|
| `/livez`, `/readyz`, `/health` | the process answers; the store, vault, identity provider and worker loop can serve | anyone |
| `/metrics` | Prometheus counts, no tenant labels | the scrape token |
| `/webhooks/:source` | signed events from other systems | HMAC signature |
| `/tasks` | create, run, cancel and list tasks | any role; a client sees only its own |
| `/signals/resolve` | wake tasks waiting on an `external.*` signal, such as a check that finished in another system; the signal carries no data, and the woken step reads the state itself | operator |
| `/waiting`, `/approvals`, `/audit`, `/events/stream` | what waits on a person, decisions, audit chain, live events | approver, operator |
| `/budget`, `/grants` | kill switch, spending caps, grants and seals | approver reads, operator changes |
| `/operations`, `/workers`, `/scopes`, `/evals`, `/retention/prune`, `/notices` | settling writes, workers and queues, actor scopes, evals, pruning, notices | operator |
| `/workers/drain`, `/admin/reload` | stop this process taking jobs, reload its environment | platform_admin |
| `/goals`, `/plans`, `/proposals`, `/releases`, `/memory`, `/sagas` and other kit groups | that kit's records | mostly approver reads, operator changes |

The server sends no CORS headers and reads the token only from the `Authorization` header. A browser page must call it from the same origin, or through a proxy that adds the header.

### Live events and webhooks

`GET /events/stream` sends each event as an SSE frame, starting at the newest. This one came from a webhook (shortened):

```text
id: 1
event: intake.accepted
data: {"seq":1,"id":"evt_…","type":"intake.accepted","source":"intake",…,"payload":{"taskId":"task_…","source":"erp","eventId":"evt-1001"}}
```

To resume, send the last `id` as `Last-Event-ID` or `?afterSeq=`. Ids count the events of all tenants, so gaps are normal. Each event type carries a fixed list of fields (`EVENT_STREAM_FIELDS`), and a stream closes after 15 minutes, so the client reconnects with its token.

Webhook sources go in the `--webhooks` file (JSON or YAML); the environment needs the `intake` kit.

```json
{ "erp": { "producerToken": "erp-producer-1", "secret": "erp-webhook-secret",
           "promptTemplate": "Check the ERP change and summarize it." } }
```

The sender signs `<source>.<timestamp>.<eventId>.<body>` with HMAC-SHA256 and sends `X-Neusym-Timestamp` (milliseconds), `X-Neusym-Event-Id` and `X-Neusym-Signature: sha256=<hex>`. The server answers `{"accepted":true,"taskId":"task_…","eventId":"evt-1001","source":"erp"}`. The same event id again gets `409 WEBHOOK_REPLAY`, and a timestamp more than 5 minutes off is refused. The body becomes untrusted context; the task's instruction is your `promptTemplate`. With `"mode": "event"`, a delivery becomes an event for trigger rules instead of a task. Outgoing notices, such as a new approval request, use the same signature: `notifier-webhook` (Enterprise) posts each one to its `url`, signed with `NOTIFIER_SECRET`.

## Coding agents without network or keys

`cli-executor` runs an external coding-agent CLI in a `runner-docker` session (or `runner-firecracker`, Enterprise and still in preview), which has no network. If that agent calls a paid model API, a proxy on the host can add the key, so the key never enters the sandbox. Neusym does not ship that proxy; it provides three hooks for one you run:

- The runner attaches one host Unix socket to the session; `runner-docker` mounts it at `/run/neusym-relay/proxy.sock`. Its folder must be in the runner's `allowedRelaySocketDirs`, which is empty (relay off) by default.
- Host code that embeds the server (`openServerWorkspace`) can pass `relaySocketProvider` in `runtimeOverrides.runner` to open one socket per session. Neusym calls it with the session's tenant, run, task and budget scope, so the proxy does not have to trust the container.
- With `billingMode: "external-proxy"`, `cli-executor` stops charging the budget itself. The proxy reserves and settles each call with `budget@1`, in process or through `/budget/attempts/*` with an operator token.

With Docker, this works on Linux, not through Docker Desktop on macOS or Windows ([Docker runner](../../drivers/runner/docker/README.md)).

## Day-to-day operations

Each command takes the environment folder and works for one tenant (`--tenant`, default `default`). A command that decides something needs `--as <person>`: the CLI records that name, and an approval checks it against the person who asked. Start with what waits on a person:

```bash
neusym waiting ./my-env
```

```text
waiting (default) · 2 item(s): 1 approval(s) · 1 operation(s) · 0 delivery failure(s)
  [approval]  apr_…  tool=ledger_post  task=task_…
  [operation] auto:01c39ad3a75c6c  status=UNKNOWN  tool=ledger_post  task=task_…
decide:     neusym approve|reject <dir> <approvalId> --as <you>
settle:     neusym reconcile <dir> <opKey> confirmed|rejected --as <you>
```

| To | Run |
|---|---|
| decide an approval | `neusym approve <dir> <approvalId> --as <you> --reason "…"` (or `reject`) |
| record what happened to an `UNKNOWN` write, after checking the other system | `neusym reconcile <dir> <opKey> confirmed --as <you> --note "…"` (or `rejected`) |
| run queued and woken tasks, and the jobs kits deferred | `neusym work <dir>`; `--watch` keeps it running until Ctrl-C or SIGTERM; exit code 1 when a task or job gave up |
| see queue depth per worker role | `neusym status <dir>` |
| see and retry failed event deliveries | `neusym events <dir> --failures`, then `--redeliver` |
| stop new model steps, sub-tasks and non-read calls for a tenant | `neusym kill-switch on <dir> --as <you> --reason "…"`; later `off` |
| keep proof that the audit chain was not rewritten | `neusym audit anchor <dir>`, stored elsewhere; later `neusym audit verify <dir> --anchor <seq>:<hash>` |
| read what the environment told people while no one watched | `neusym notices list <dir>`, then `neusym notices ack <dir> <noticeId>` ([below](#notices)) |
| delete old records | `neusym retention prune <dir> --days <n>` |
| see where the store differs from the seed files, and make chosen entries match | `neusym seeds status <dir>`; `neusym seeds apply <dir> --only <kind>:<id> --as <you> --reason "…"` ([When a seed file changes](../guides/domain-packs-and-connectors.md#when-a-seed-file-changes)) |

[Authority and Safety](../concepts/authority-and-safety.md) explains approvals, unknown writes, the kill switch and the audit chain, with output from each command.

`retention prune` takes `--days <n>` or `--before <iso-date>` and, optionally, `--target` `tasks`, `feedback`, `evals` or `events` (repeatable; default: every target the environment supports). For one tenant, it deletes what is older than the cutoff: finished tasks with their runs, feedback, eval recordings and events. Unfinished tasks, events a consumer has not handled yet, and the audit chain stay. If a named target cannot be pruned, nothing is:

```text
This workspace cannot prune feedback: Port "diagnostics@1" is not loaded or does not support pruneFeedback. Nothing was pruned.
```

The terminal UI (`neusym-tui`) shows what waits on you, live events and the kill switch on one screen, over the server's API ([Terminal UI](../../apps/tui/README.md)).

### Notices

Kits tell people when something waits on them or went wrong: an approval asked for, a review that needs an arbiter, a spent budget. These notices go to the `notifier@1` driver. With `local`, `notifier-file` keeps each one as a file under `.neusym/notices/`, readable by its owner only. They are still there after the process that sent them stops, and the server, `neusym work` and the command line all see one inbox. Each notice also goes to the server's log or the command's stderr as a line.

```bash
neusym notices list ./my-env
```

```text
notices (default) · 2 notice(s): 2 pending · 0 acknowledged
  ntc_893c0b47-…  pending       2026-12-14T21:26:38.033Z  [approval_requested] apr_01: Approval requested — ledger_post waits for a decision
  ntc_94de81d2-…  pending       2026-12-14T21:26:38.084Z  [alert/urgent] budget-exhausted:scope-nightly: Budget spent — scope-nightly reached maxCostUsd
acknowledge: neusym notices ack <dir> <noticeId>
```

`--status pending` or `acknowledged` and `--kind <kind>` filter the list, and `--json` prints the records. `neusym notices ack <dir> <noticeId>` marks one as seen; acknowledging it again fails and says when it was first acknowledged. Over HTTP, an operator uses `GET /notices` (with the same `status` and `kind` query parameters) and `POST /notices/:id/ack`. By default a notice is dropped after 30 days, and a tenant keeps at most 1,000, acknowledged ones dropped first (`maxAgeDays` and `maxNoticesPerTenant` of the [file notifier](../../drivers/notifier/file/README.md)).

Both work only with a notifier whose inbox outlives the process (capability `durable`). `notifier-cli`, which the `test` profile binds, keeps notices in one process's memory, so listing them would show only that process's notices and lose them at its restart. The command refuses instead, and the server answers `501 NOTICES_NOT_KEPT` with the same message:

```text
The bound notifier, notifier-cli, keeps notices only in the memory of the process that took them, so they cannot be listed or acknowledged here. Bind a notifier whose inbox outlives the process (capability "durable"), such as @neusym/driver-notifier-file.
```

`notifier-webhook` (Enterprise) posts each notice to a receiver of yours instead ([Live events and webhooks](#live-events-and-webhooks)).
