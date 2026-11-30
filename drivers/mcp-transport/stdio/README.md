# @neusym/driver-mcp-transport-stdio

Production stdio MCP transport driver (JSON-RPC 2.0 over newline-delimited child-process stdio with scrubbed environment, bounded buffers, and pagination).

## Manifest Overview

| Field | Value |
|---|---|
| **Driver ID** | `mcp-transport-stdio` |
| **Package** | `@neusym/driver-mcp-transport-stdio@0.1.0` |
| **Port** | `mcp-transport@1` |
| **Target Profile** | `by-need` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Network Access** | No (`network: false`) |
| **Capabilities** | `stdio` |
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
    "driver": "@neusym/driver-mcp-transport-stdio",
    "config": {},
    "secrets": {}
  }
}
```
