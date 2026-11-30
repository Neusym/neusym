# Neusym Drivers Catalog

Profiles bind drivers declaratively (`@neusym/profiles` for `test` / `local`, `@neusym/profiles-ee` for `self-host`).

<!-- BEGIN:AUTO:DRIVERS_CATALOG -->
> **Inventory:** **38** built drivers across **15** driver ports (**27** `Apache-2.0` · **11** Enterprise).

| Port | Driver | Status | Edition | Profile | Network | Capabilities |
|---|---|---|---|---|---|---|
| `a2a-transport@1` | [`a2a-transport-http`](./a2a-transport/http/README.md) | Built | Enterprise | `by-need` | Yes | `http` |
| `a2a-transport@1` | [`a2a-transport-scripted`](./a2a-transport/scripted/README.md) | Built | Apache-2.0 | `test` | No | `test-only` |
| `blobs@1` | [`blobs-fs`](./blobs/fs/README.md) | Built | Apache-2.0 | `local` | No | `content-addressed`, `durable` |
| `blobs@1` | [`blobs-memory`](./blobs/memory/README.md) | Built | Apache-2.0 | `test` | No | `content-addressed` |
| `blobs@1` | [`blobs-s3`](./blobs/s3/README.md) | Built | Enterprise | `self-host` | Yes | `content-addressed`, `durable` |
| `bus@1` | [`bus-inproc`](./bus/inproc/README.md) | Built | Apache-2.0 | `local` | No | `replay` |
| `bus@1` | [`bus-postgres`](./bus/postgres/README.md) | Built | Enterprise | `self-host` | Yes | `replay`, `multi-process` |
| `cli-harness@1` | [`cli-harness-acp`](./cli-harness/acp/README.md) | Built | Apache-2.0 | `by-need` | No | `streaming`, `multi-adapter` |
| `cli-harness@1` | [`cli-harness-scripted`](./cli-harness/scripted/README.md) | Built | Apache-2.0 | `test` | No | `streaming`, `multi-adapter`, `test-only` |
| `embedding@1` | [`embedding-openai-compat`](./embedding/openai-compat/README.md) | Built | Apache-2.0 | `by-need` | Yes | `vectors` |
| `identity@1` | [`identity-local-token`](./identity/local-token/README.md) | Built | Apache-2.0 | `local` | No | `bearer`, `hmac-webhook` |
| `identity@1` | [`identity-oidc`](./identity/oidc/README.md) | Built | Enterprise | `self-host` | Yes | `bearer`, `hmac-webhook`, `oidc`, `sso` |
| `mcp-transport@1` | [`mcp-transport-http`](./mcp-transport/http/README.md) | Built | Apache-2.0 | `by-need` | Yes | `http` |
| `mcp-transport@1` | [`mcp-transport-scripted`](./mcp-transport/scripted/README.md) | Built | Apache-2.0 | `test` | No | `test-only` |
| `mcp-transport@1` | [`mcp-transport-stdio`](./mcp-transport/stdio/README.md) | Built | Apache-2.0 | `by-need` | No | `stdio` |
| `model@1` | [`model-ai-sdk`](./model/ai-sdk/README.md) | Built | Apache-2.0 | `by-need` | Yes | `tool-calling`, `multi-provider`, `structured-output`, `streaming`, `multimodal` |
| `model@1` | [`model-claude-cli`](./model/claude-cli/README.md) | Built | Apache-2.0 | `by-need` | Yes | `tool-calling`, `structured-output` |
| `model@1` | [`model-openai-compat`](./model/openai-compat/README.md) | Built | Apache-2.0 | `local` | Yes | `tool-calling`, `structured-output`, `streaming`, `multimodal` |
| `model@1` | [`model-scripted`](./model/scripted/README.md) | Built | Apache-2.0 | `test` | No | `deterministic`, `streaming`, `multimodal` |
| `notifier@1` | [`notifier-cli`](./notifier/cli/README.md) | Built | Apache-2.0 | `local` | No | `inbox` |
| `notifier@1` | [`notifier-webhook`](./notifier/webhook/README.md) | Built | Enterprise | `self-host` | Yes | `inbox`, `webhook` |
| `queue@1` | [`queue-memory`](./queue/memory/README.md) | Built | Apache-2.0 | `test` | No | `lease`, `fencing`, `priority`, `fair-lease`, `push-notify` |
| `queue@1` | [`queue-postgres`](./queue/postgres/README.md) | Built | Enterprise | `self-host` | Yes | `durable`, `lease`, `fencing`, `priority`, `fair-lease`, `push-notify` |
| `queue@1` | [`queue-sqlite`](./queue/sqlite/README.md) | Built | Apache-2.0 | `local` | No | `durable`, `lease`, `fencing`, `priority`, `fair-lease`, `push-notify` |
| `runner@1` | [`runner-docker`](./runner/docker/README.md) | Built | Apache-2.0 | `local` | No | `offline-container`, `sessions`, `interactive-sessions` |
| `runner@1` | [`runner-firecracker`](./runner/firecracker/README.md) | Built | Enterprise | `self-host` | No | `microvm`, `sessions`, `interactive-sessions` |
| `runner@1` | [`runner-process`](./runner/process/README.md) | Built | Apache-2.0 | `test-only` | No | `test-only`, `sessions`, `interactive-sessions` |
| `search-index@1` | [`search-index-local-fts`](./search-index/local-fts/README.md) | Built | Apache-2.0 | `local` | No | `durable`, `fts`, `scope-filter` |
| `search-index@1` | [`search-index-memory`](./search-index/memory/README.md) | Built | Apache-2.0 | `test` | No | `fts`, `scope-filter` |
| `search-index@1` | [`search-index-postgres`](./search-index/postgres/README.md) | Built | Enterprise | `self-host` | Yes | `durable`, `fts`, `scope-filter` |
| `store@1` | [`store-memory`](./store/memory/README.md) | Built | Apache-2.0 | `test` | No | `fencing` |
| `store@1` | [`store-postgres`](./store/postgres/README.md) | Built | Enterprise | `self-host` | Yes | `durable`, `fencing`, `dialect:postgres` |
| `store@1` | [`store-sqlite`](./store/sqlite/README.md) | Built | Apache-2.0 | `local` | No | `durable`, `fencing`, `dialect:sqlite` |
| `telemetry@1` | [`telemetry-jsonl`](./telemetry/jsonl/README.md) | Built | Apache-2.0 | `local` | No | `traces`, `cost`, `read` |
| `telemetry@1` | [`telemetry-memory`](./telemetry/memory/README.md) | Built | Apache-2.0 | `test` | No | `traces`, `cost`, `read` |
| `telemetry@1` | [`telemetry-otel-genai`](./telemetry/otel-genai/README.md) | Built | Enterprise | `self-host` | Yes | `traces`, `cost`, `otlp` |
| `vault@1` | [`vault-env`](./vault/env/README.md) | Built | Apache-2.0 | `local` | No | `redact` |
| `vault@1` | [`vault-openbao`](./vault/openbao/README.md) | Built | Enterprise | `self-host` | Yes | `redact`, `dynamic-lease` |
<!-- END:AUTO:DRIVERS_CATALOG -->
