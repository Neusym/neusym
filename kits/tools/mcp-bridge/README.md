# @nsym/kit-mcp-bridge

Schema-pinned Model Context Protocol (MCP) tool bridge connecting operator-declared remote tools over `mcp-transport@1` (`stdio`, `http`, or `scripted`) with per-call `schemaSha256` drift protection (`MCP_SCHEMA_DRIFT`) and untrusted-by-default output wrapping.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `mcp-bridge` |
| **Package** | `@nsym/kit-mcp-bridge@0.1.0` |
| **Section** | `tools` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `draft` |
| **Provides Ports** | — |
| **Requires Ports** | `tools@1`, `mcp-transport@1` |
| **Optional Ports** | — |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `defaultTimeoutMs` | `integer` | `30000` | No | Default timeout in milliseconds passed to mcp-transport callTool. *(min: 100, max: 300000)* |
| `schemaPinCacheMs` | `integer` | `0` | No | How long in milliseconds a verified remote schema hash is cached per (tenant, server, tool). 0 (default) re-verifies before every call. *(min: 0, max: 3600000)* |
| `tools` | `object[]` | `[]` | No | Pinned remote MCP tools registered onto tools@1 with operator-authored Neusym input schemas and remote schema SHA-256 hashes. |

## Workspace Wiring

```yaml
level: draft
kits:
  - "@nsym/kit-mcp-bridge@0.1.0"
```
