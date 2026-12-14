# @neusym/profiles

Built-in **Apache-2.0 Open Source** driver binding profiles (`test` and `local`) for Neusym workspaces.

> For the multi-process production self-host stack (Postgres, S3, OpenBao, OIDC, OTel GenAI, Webhook), see `@neusym/profiles-ee` (`profiles-ee/`).

## Exported Profiles

### 1. `test` (`./test` → `test.profile.json`)
Zero-I/O, deterministic in-memory profile for offline unit, acceptance, and CI runs.

| Port | Driver | Notes |
|---|---|---|
| `store@1` | `@neusym/driver-store-memory` | In-memory CAS & event log |
| `bus@1` | `@neusym/driver-bus-inproc` | In-process ordered event delivery |
| `vault@1` | `@neusym/driver-vault-env` | Environment-backed secrets |
| `blobs@1` | `@neusym/driver-blobs-memory` | In-memory SHA-256 blobs |
| `runner@1` | `@neusym/driver-runner-process` | Clean-env test-only process runner with sessions |
| `queue@1` | `@neusym/driver-queue-memory` | In-memory leased job queue |
| `search-index@1` | `@neusym/driver-search-index-memory` | In-memory scope-filtered index |
| `model@1` | `@neusym/driver-model-scripted` | Deterministic scripted turns |
| `telemetry@1` | `@neusym/driver-telemetry-memory` | In-memory readable spans |
| `identity@1` | `@neusym/driver-identity-local-token` | Constant-time Bearer & HMAC webhook auth |
| `notifier@1` | `@neusym/driver-notifier-cli` | CLI notice inbox |
| `cli-harness@1` | `@neusym/driver-cli-harness-scripted` | Deterministic scripted CLI harness |
| `mcp-transport@1` | `@neusym/driver-mcp-transport-scripted` | Deterministic scripted MCP transport |
| `a2a-transport@1` | `@neusym/driver-a2a-transport-scripted` | Deterministic scripted A2A transport |

### 2. `local` (`./local` → `local.profile.json`)
Single-machine durable profile: `node:sqlite` WAL (`synchronous = FULL`), offline Docker sandbox, filesystem blobs, local JSONL traces, and notices kept as files (`neusym notices` lists them).

| Port | Driver | Default Config | Secrets |
|---|---|---|---|
| `store@1` | `@neusym/driver-store-sqlite` | `path: ".neusym/state.db"` | — |
| `bus@1` | `@neusym/driver-bus-inproc` | `{}` | — |
| `vault@1` | `@neusym/driver-vault-env` | `{}` | — |
| `blobs@1` | `@neusym/driver-blobs-fs` | `rootDir: ".neusym/blobs"` | — |
| `runner@1` | `@neusym/driver-runner-docker` | `network: "none"` | — |
| `queue@1` | `@neusym/driver-queue-sqlite` | `leaseMs: 60000` | — |
| `search-index@1` | `@neusym/driver-search-index-local-fts` | `path: ".neusym/index.db"` | — |
| `model@1` | `@neusym/driver-model-openai-compat` | `baseUrl: "http://127.0.0.1:11434/v1"`, `defaultModel: "llama3.2"` | `apiKey: "vault?:MODEL_API_KEY"` |
| `telemetry@1` | `@neusym/driver-telemetry-jsonl` | `file: ".neusym/traces.jsonl"` | — |
| `identity@1` | `@neusym/driver-identity-local-token` | `{}` | `token: "vault?:LOCAL_API_TOKEN"`, `webhookSecret: "vault?:WEBHOOK_SECRET"` |
| `notifier@1` | `@neusym/driver-notifier-file` | `dir: ".neusym/notices"` | — |

## Usage in `workspace.yaml` / `workspace.json`

```yaml
level: review
profile: local
```

Drivers are selected on demand (`@neusym/loader` `selectNeededDriverPorts`)—only ports required by the workspace's `level`, its loaded kits, and its packs and their connectors are instantiated. Individual bindings can be overridden via `bindingOverrides`.

## License

`Apache-2.0`
