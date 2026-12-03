# @neusym/driver-mcp-transport-http

Production Streamable HTTP MCP transport driver (JSON-RPC 2.0 over HTTPS with JSON and SSE response parsing, session handshake, leased auth headers, and pagination).

## Manifest Overview

| Field | Value |
|---|---|
| **Driver ID** | `mcp-transport-http` |
| **Package** | `@neusym/driver-mcp-transport-http@0.1.0` |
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
| `maxSessions` | `integer` | `1000` | No | Sessions kept at once (one per tenant and server). A new one ends the least recently used idle one and sends its DELETE; sessions serving a call are never ended for it. |
| `sessionIdleMs` | `integer` | `600000` | No | A session with no call for this long is ended and its DELETE sent; `0` keeps it until it is evicted or the driver closes. |
| `servers` | `object` | `{}` | No | — |

## Idempotency keys

A `callTool` request with `idempotencyKey` (an MCP bridge tool with `forwardHttpIdempotencyKey` sends the call's operation key) goes out with an `Idempotency-Key` header, so a server or API gateway that deduplicates writes recognizes a retry. A key that is not 1-255 visible ASCII characters is refused (`MCP_INVALID_IDEMPOTENCY_KEY`) before anything is sent.

## Profile / Override Binding

```json
{
  "mcp-transport": {
    "driver": "@neusym/driver-mcp-transport-http",
    "config": {},
    "secrets": {}
  }
}
```
