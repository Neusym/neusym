# @nsym/profiles

Built-in **Apache-2.0 Open Source** engine binding profiles (`test` and `local`) for Neusym workspaces.

> For the multi-process production self-host stack (Postgres, S3, OpenBao, OIDC, OTel GenAI, Webhook), see `@nsym-ee/profiles` (`profiles-ee/`).

## Exported Profiles

### 1. `test` (`./test` → `test.profile.json`)
Zero-I/O, deterministic in-memory profile for offline unit, acceptance, and CI runs.

| Port | Driver | Notes |
|---|---|---|
| `store@1` | `@nsym/engine-store-memory` | In-memory CAS & event log |
| `bus@1` | `@nsym/engine-bus-inproc` | In-process ordered event delivery |
| `vault@1` | `@nsym/engine-vault-env` | Environment-backed secrets |
| `blobs@1` | `@nsym/engine-blobs-memory` | In-memory SHA-256 blobs |
| `runner@1` | `@nsym/engine-runner-process` | Clean-env test-only process runner with sessions |
| `queue@1` | `@nsym/engine-queue-memory` | In-memory leased job queue |
| `index@1` | `@nsym/engine-index-memory` | In-memory scope-filtered index |
| `model@1` | `@nsym/engine-model-scripted` | Deterministic scripted turns |
| `telemetry@1` | `@nsym/engine-telemetry-memory` | In-memory readable spans |
| `identity@1` | `@nsym/engine-identity-local-token` | Constant-time Bearer & HMAC webhook auth |
| `notifier@1` | `@nsym/engine-notifier-cli` | CLI notice inbox |
| `cli-harness@1` | `@nsym/engine-cli-harness-scripted` | Deterministic scripted CLI harness |
| `mcp-transport@1` | `@nsym/engine-mcp-transport-scripted` | Deterministic scripted MCP transport |
| `a2a-transport@1` | `@nsym/engine-a2a-transport-scripted` | Deterministic scripted A2A transport |

### 2. `local` (`./local` → `local.profile.json`)
Single-machine durable profile: `node:sqlite` WAL (`synchronous = FULL`), offline Docker sandbox, filesystem blobs, and local JSONL traces.

| Port | Driver | Default Config | Secrets |
|---|---|---|---|
| `store@1` | `@nsym/engine-store-sqlite` | `path: ".nsym/state.db"` | — |
| `bus@1` | `@nsym/engine-bus-inproc` | `{}` | — |
| `vault@1` | `@nsym/engine-vault-env` | `{}` | — |
| `blobs@1` | `@nsym/engine-blobs-fs` | `rootDir: ".nsym/blobs"` | — |
| `runner@1` | `@nsym/engine-runner-docker` | `network: "none"` | — |
| `queue@1` | `@nsym/engine-queue-sqlite` | `leaseMs: 60000` | — |
| `index@1` | `@nsym/engine-index-local-fts` | `path: ".nsym/index.db"` | — |
| `model@1` | `@nsym/engine-model-openai-compat` | `baseUrl: "http://127.0.0.1:11434/v1"`, `defaultModel: "local-default"` | `apiKey: "vault?:MODEL_API_KEY"` |
| `telemetry@1` | `@nsym/engine-telemetry-jsonl` | `file: ".nsym/traces.jsonl"` | — |
| `identity@1` | `@nsym/engine-identity-local-token` | `{}` | `token: "vault?:LOCAL_API_TOKEN"`, `webhookSecret: "vault?:WEBHOOK_SECRET"` |
| `notifier@1` | `@nsym/engine-notifier-cli` | `{}` | — |

## Usage in `workspace.yaml` / `workspace.json`

```yaml
level: review
profile: local
```

Engines are selected on demand (`@nsym/loader` `selectNeededEnginePorts`)—only ports required by the workspace's `level` and loaded kits are instantiated. Individual bindings can be overridden via `bindingOverrides`.

## License

`Apache-2.0`
