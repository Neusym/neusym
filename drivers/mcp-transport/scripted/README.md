# @neusym/driver-mcp-transport-scripted

Deterministic scripted MCP transport driver for contract and acceptance tests.

## Manifest Overview

| Field | Value |
|---|---|
| **Driver ID** | `mcp-transport-scripted` |
| **Package** | `@neusym/driver-mcp-transport-scripted@0.1.0` |
| **Port** | `mcp-transport@1` |
| **Target Profile** | `test` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Network Access** | No (`network: false`) |
| **Capabilities** | `test-only` |
| **Requires Ports** | — |

## Configuration (`configSchema`)

No configuration options (`{}`).

## Profile / Override Binding

```json
{
  "mcp-transport": {
    "driver": "@neusym/driver-mcp-transport-scripted",
    "config": {},
    "secrets": {}
  }
}
```
