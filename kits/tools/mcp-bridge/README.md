# @neusym/kit-mcp-bridge

Schema-pinned Model Context Protocol (MCP) tool bridge connecting operator-declared remote tools over `mcp-transport@1` (`stdio`, `http`, or `scripted`) with per-call `schemaSha256` drift protection (`MCP_SCHEMA_DRIFT`) and untrusted-by-default output wrapping.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `mcp-bridge` |
| **Package** | `@neusym/kit-mcp-bridge@0.1.0` |
| **Section** | `tools` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `draft` |
| **Provides Ports** | — |
| **Requires Ports** | `tools@1`, `mcp-transport@1` |
| **Optional Ports** | — |

## Events

- **Publishes:** `mcp.schema_drift`
- **Listens:** —

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `defaultTimeoutMs` | `integer` | `30000` | No | Default timeout in milliseconds passed to mcp-transport callTool. *(min: 100, max: 300000)* |
| `schemaPinCacheMs` | `integer` | `0` | No | How long in milliseconds a verified remote schema hash is cached per (tenant, server, tool). 0 (default) re-verifies before every call. A process caches at most 10,000 pins and drops the oldest first. *(min: 0, max: 3600000)* |
| `tools` | `object[]` | `[]` | No | Pinned remote MCP tools registered onto tools@1 with operator-authored Neusym input schemas and remote schema SHA-256 hashes. |

### Per-tool options (`tools[]`)

| Field | Allowed effects | Behaviour |
|---|---|---|
| `isErrorOutcome` | any (journaled for `execute`, `commit`) | How a remote `isError: true` is journaled: `"unknown"` (default) parks the operation for reconciliation (`UNKNOWN`); `"rejected"` marks it `REJECTED` (use only when the remote sets `isError` solely on definitive pre-mutation refusals). |
| `parallelSafe` | `read` | Lets the gateway run the tool concurrently. |
| `idempotentByOpKey` + `opKeyArgName` / `forwardHttpIdempotencyKey` | `execute`, `commit` | Declares the remote idempotent by opKey; it needs `opKeyArgName` (the remote argument that receives `env.opKey`) or `forwardHttpIdempotencyKey` (the transport sends `env.opKey` as the HTTP `Idempotency-Key` header), so a retried write carries its key. Either one can also be set alone. |
| `opKeyFields` | `execute`, `commit` | The arguments that name the business operation: the gateway keys the call on them (`tools@1` `opKeyFields`), so the same operation is one journal record from any task or call. |
| `declassifies` | `read` | `{ outputSchema, parseTextJson? }`: the bridge returns the extracted JSON object so `tool-gateway` validates it (and its `declassificationAllowlist`) before `injection-guard` treats it as declassified. An unsafe `outputSchema` is refused at startup; the result must be one `json` block, or one JSON `text` block unless `parseTextJson: false`, else `MCP_DECLASSIFY_EXTRACT_FAILED`. |
| `targetStateReader` | `commit` | `{ server?, remoteName, schemaSha256, argMap?, timeoutMs? }`: a schema-pinned remote read the gateway hashes so a `commit` approval is bound to live target state (`APPROVAL_TARGET_STATE_CHANGED` on drift; a failing reader fails closed with `TARGET_STATE_UNREADABLE`). |
| `probeReader` | `execute`, `commit` | `{ server?, remoteName, schemaSha256, opKeyArgName, argMap?, statusField, confirmedValues, rejectedValues, pendingValues?, timeoutMs? }`: a schema-pinned remote status read that gives the tool `probeOperation`, so `operation-journal` settles an `UNKNOWN` write on its own. It is called with the operation key in `opKeyArgName` (plus `argMap` fields of the call's stored, redacted arguments); `statusField` in its JSON result maps to `CONFIRMED`, `REJECTED` (`MCP_REMOTE_REJECTED`), or stays pending for any other value. |

### Remote errors

A remote result with `isError: true` never resolves as success: the bridge throws `MCP_TOOL_ERROR` (with a bounded text summary, `retryable: false`, never `not_started`), so `operation-journal` records `UNKNOWN` or `REJECTED`, never `CONFIRMED`. Transport failures stay retryable; schema drift (`MCP_SCHEMA_DRIFT`: tool not advertised, schema hash changed, or a driver-reported hash that does not match the schema) is refused before the call is sent, marked `not_started`, and published as `mcp.schema_drift`.

## Workspace Wiring

```yaml
level: draft
kits:
  - "@neusym/kit-mcp-bridge@0.1.0"
```
