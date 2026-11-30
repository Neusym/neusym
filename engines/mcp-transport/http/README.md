# @neusym/engine-mcp-transport-http

Production Streamable HTTP MCP transport driver (JSON-RPC 2.0 over HTTPS with JSON and SSE response parsing, session handshake, leased auth headers, and pagination).

## Manifest Overview

| Field | Value |
|---|---|
| **Engine ID** | `mcp-transport-http` |
| **Package** | `@neusym/engine-mcp-transport-http@0.1.0` |
| **Port** | `mcp-transport@1` |
| **Target Profile** | `by-need` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Network Access** | Yes (`network: true`) |
| **Capabilities** | `http` |
| **Requires Ports** | — |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `clientName` | `string` | `"neusym"` | No | *(minLength: 1)* |
| `clientVersion` | `string` | `"0.1.0"` | No | *(minLength: 1)* |
| `servers` | `object` | `{}` | No | — |

## Profile / Override Binding

```json
{
  "mcp-transport": {
    "driver": "@neusym/engine-mcp-transport-http",
    "config": {},
    "secrets": {}
  }
}
```
